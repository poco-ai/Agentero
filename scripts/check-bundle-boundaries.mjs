// Static bundle-boundary gate: lightweight window entries must never statically
// pull heavyweight engines (PDFium/EmbedPDF, Plate, Yjs, pdf-lib, Shiki) into
// their entry chunk. Dynamic `import()` edges are allowed; type-only imports
// are ignored.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const depcruiseBin = (() => {
	const local = resolve(
		"node_modules",
		".bin",
		process.platform === "win32" ? "depcruise.cmd" : "depcruise",
	);
	return existsSync(local) ? local : "depcruise";
})();

const FORBIDDEN_PACKAGES = [
	"@embedpdf/",
	"platejs",
	"@platejs/",
	"yjs",
	"pdf-lib",
	"shiki",
];

const ENTRY_RULES = [
	{
		entry: "src/main.tsx",
		label: "main.tsx",
		forbiddenPackages: FORBIDDEN_PACKAGES,
	},
	{
		entry: "src/components/settings/settings-native-root.tsx",
		label: "settings",
		forbiddenPackages: FORBIDDEN_PACKAGES,
	},
	{
		entry: "src/components/shell/feature-window-root.tsx",
		label: "feature-window-root.tsx",
		forbiddenPackages: FORBIDDEN_PACKAGES,
	},
	{
		entry: "src/components/viewer/index.ts",
		label: "viewer barrel",
		forbiddenPackages: ["@embedpdf/"],
		forbiddenSources: ["src/components/viewer/pdf/pdf-viewer.tsx"],
	},
];

function isForbiddenPackage(dep, patterns) {
	const mod = dep.module ?? "";
	const resolved = dep.resolved ?? "";
	return patterns.some((pattern) => {
		if (pattern.endsWith("/")) {
			return (
				mod.startsWith(pattern) ||
				resolved.includes(`/node_modules/${pattern}`) ||
				resolved.includes(`/${pattern.slice(0, -1).replace("/", "+")}@`)
			);
		}
		return (
			mod === pattern ||
			mod.startsWith(`${pattern}/`) ||
			resolved.includes(`/node_modules/${pattern}/`) ||
			resolved.includes(`/${pattern}@`)
		);
	});
}

function findShortestStaticPath(bySrc, entry, matchDep) {
	const queue = [[entry]];
	const visited = new Set([entry]);
	while (queue.length > 0) {
		const path = queue.shift();
		const current = path[path.length - 1];
		const mod = bySrc.get(current);
		if (!mod) continue;
		for (const dep of mod.dependencies) {
			if (dep.dependencyTypes?.includes("type-only") || dep.dynamic) continue;
			if (matchDep(dep)) {
				return [...path, dep.module || dep.resolved];
			}
			if (dep.resolved?.startsWith("src/") && !visited.has(dep.resolved)) {
				visited.add(dep.resolved);
				queue.push([...path, dep.resolved]);
			}
		}
	}
	return null;
}

function staticClosureSize(bySrc, entry) {
	const visited = new Set();
	const stack = [entry];
	while (stack.length > 0) {
		const current = stack.pop();
		if (visited.has(current)) continue;
		visited.add(current);
		const mod = bySrc.get(current);
		if (!mod) continue;
		for (const dep of mod.dependencies) {
			if (dep.dependencyTypes?.includes("type-only") || dep.dynamic) continue;
			if (dep.resolved?.startsWith("src/")) stack.push(dep.resolved);
		}
	}
	return visited.size;
}

const { modules } = JSON.parse(
	execFileSync(
		depcruiseBin,
		["--config", ".dependency-cruiser.cjs", "--output-type", "json", "src"],
		{ maxBuffer: 64 * 1024 * 1024, shell: process.platform === "win32" },
	),
);
const bySrc = new Map(modules.map((mod) => [mod.source, mod]));

const summary = [];
for (const rule of ENTRY_RULES) {
	if (!bySrc.has(rule.entry)) {
		console.error(`Bundle boundary entry missing: ${rule.entry}`);
		process.exitCode = 1;
		continue;
	}
	summary.push(`${rule.label}=${staticClosureSize(bySrc, rule.entry)}`);

	for (const pkg of rule.forbiddenPackages ?? []) {
		const path = findShortestStaticPath(bySrc, rule.entry, (dep) =>
			isForbiddenPackage(dep, [pkg]),
		);
		if (path) {
			console.error(
				`Bundle boundary violation: ${rule.label} statically reaches ${pkg}:\n  ${path.join(" -> ")}`,
			);
			process.exitCode = 1;
		}
	}
	for (const forbiddenSrc of rule.forbiddenSources ?? []) {
		const path = findShortestStaticPath(
			bySrc,
			rule.entry,
			(dep) => dep.resolved === forbiddenSrc,
		);
		if (path) {
			console.error(
				`Bundle boundary violation: ${rule.label} statically reaches ${forbiddenSrc}:\n  ${path.join(" -> ")}`,
			);
			process.exitCode = 1;
		}
	}
}

if (!process.exitCode) {
	console.log(`Bundle boundaries OK (${summary.join(", ")})`);
}
