// A domain can depend on many files in a peer without a file-level cycle.
// Include lazy imports and type references so every domain has a single direction.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseSync } from "vite";

const depcruiseBin = (() => {
	const local = resolve(
		"node_modules",
		".bin",
		process.platform === "win32" ? "depcruise.cmd" : "depcruise",
	);
	return existsSync(local) ? local : "depcruise";
})();

// Reject any runtime React / UI-primitive import inside pure TypeScript `src/lib/**`.
const FORBIDDEN_LIB_RUNTIME_IMPORT =
	/^(?:lucide-react|dockview-react|radix-ui|@base-ui\/|@tanstack\/react-pacer|.*\/react(?:\/|$))/;

const { modules, summary } = JSON.parse(
	execFileSync(
		depcruiseBin,
		["--config", ".dependency-cruiser.cjs", "--output-type", "json", "src"],
		{ maxBuffer: 64 * 1024 * 1024, shell: process.platform === "win32" },
	),
);
const domain = (path) => path.match(/^src\/lib\/([^/]+?)(?:\/|\.tsx?$)/)?.[1];
const edges = new Map();
const counts = { runtime: 0, dynamic: 0, types: 0 };
for (const { source, dependencies } of modules) {
	const from = domain(source);
	if (!from) continue;
	for (const dep of dependencies) {
		const to = domain(dep.resolved);
		const type = dep.dependencyTypes.includes("type-only");
		if (!type && FORBIDDEN_LIB_RUNTIME_IMPORT.test(dep.module)) {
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
		if (!edges.has(from)) edges.set(from, new Map());
		edges.get(from).set(to, `${source} -> ${dep.resolved} (${kind})`);
	}
}

// Walk domains, retaining one concrete import for each step of a cycle.
const visited = new Set();
const stack = [];
function visit(name) {
	const start = stack.indexOf(name);
	if (start >= 0) {
		const cycle = [...stack.slice(start), name];
		console.error("Domain cycle:", cycle.join(" -> "));
		for (let i = 1; i < cycle.length; i++) {
			console.error(edges.get(cycle[i - 1]).get(cycle[i]));
		}
		process.exitCode = 1;
		return;
	}
	if (visited.has(name)) return;
	visited.add(name);
	stack.push(name);
	for (const next of edges.get(name)?.keys() ?? []) visit(next);
	stack.pop();
}
for (const name of edges.keys()) visit(name);
console.log("Cross-domain edges", counts, "domains", visited.size);
for (const violation of summary.violations) {
	console.error(violation.rule.name, violation.from, violation.to);
	if (violation.rule.severity === "error") process.exitCode = 1;
}
