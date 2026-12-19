// A domain can depend on many files in a peer without a file-level cycle.
// Keep the remaining reciprocal runtime dependencies explicit and reviewable.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseSync } from "vite";

const { modules, summary } = JSON.parse(
	execFileSync(
		"depcruise",
		["--config", ".dependency-cruiser.cjs", "--output-type", "json", "src"],
		{ maxBuffer: 64 * 1024 * 1024, shell: process.platform === "win32" },
	),
);
const domain = (path) => path.match(/^src\/lib\/([^/]+)\//)?.[1];
const edges = new Map();
const counts = { runtime: 0, dynamic: 0, types: 0 };
for (const { source, dependencies } of modules) {
	const from = domain(source);
	if (!from) continue;
	for (const dep of dependencies) {
		const to = domain(dep.resolved);
		const type = dep.dependencyTypes.includes("type-only");
		if (
			!type &&
			/^(lucide-react|better-auth\/react|@tanstack\/react-pacer|@platejs\/selection\/react)$/.test(
				dep.module,
			)
		) {
			// Some export maps resolve as unknown in dependency-cruiser. Check the syntax.
			const { program: ast } = parseSync(source, readFileSync(source, "utf8"));
			const runtime = ast.body.some(
				(node) =>
					node.source?.value === dep.module &&
					node.importKind !== "type" &&
					node.exportKind !== "type",
			);
			if (runtime || dep.dynamic)
				throw new Error(`${source} imports ${dep.module}`);
		}
		if (!to || from === to) continue;
		const kind = type ? "types" : dep.dynamic ? "dynamic" : "runtime";
		counts[kind]++;
		if (kind === "runtime")
			edges.set(`${from} ${to}`, `${source} -> ${dep.resolved}`);
	}
}
const pairs = [...edges.keys()]
	.filter((pair) => {
		const [a, b] = pair.split(" ");
		return a < b && edges.has(`${b} ${a}`);
	})
	.sort();
console.log("Cross-domain edges", counts, "reciprocal pairs", pairs.length);
const baseline = new Set(
	readFileSync(new URL("./domain-pairs.txt", import.meta.url), "utf8")
		.trim()
		.split(/\r?\n/)
		.filter(Boolean),
);
for (const pair of pairs) {
	if (baseline.delete(pair)) continue;
	console.error(
		pair,
		edges.get(pair),
		edges.get(pair.split(" ").reverse().join(" ")),
	);
	process.exitCode = 1;
}
for (const pair of baseline) {
	console.error(
		"Remove obsolete reciprocal pair from scripts/domain-pairs.txt:",
		pair,
	);
	process.exitCode = 1;
}
for (const violation of summary.violations) {
	console.error(violation.rule.name, violation.from, violation.to);
	if (violation.rule.severity === "error") process.exitCode = 1;
}
