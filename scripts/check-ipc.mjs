// Guard direct calls against the generated Result-returning command set.
import { globSync, readFileSync } from "node:fs";
import { parseSync } from "vite";

const bindings = readFileSync("src/generated/bindings.ts", "utf8");
const fallible = new Set(
	[...bindings.matchAll(/^\s*(\w+): .*=> typedError</gm)].map((m) => m[1]),
);
if (!fallible.size) throw new Error("No typed IPC commands found");

for (const path of globSync("src/**/*.{ts,tsx}")) {
	const source = readFileSync(path, "utf8");
	if (!source.includes("commands") || !source.includes("generated/bindings"))
		continue;
	function visit(node) {
		if (!node || typeof node !== "object") return;
		if (node.type === "CallExpression") {
			const { callee } = node;
			if (
				["callCommand", "callCommandResult", "fireCommand"].includes(
					callee.name,
				)
			)
				return;
			if (
				callee.object?.name === "commands" &&
				fallible.has(callee.property?.name)
			) {
				const line = source.slice(0, node.start).split("\n").length;
				console.error(
					`${path}:${line} wrap ${callee.property.name} with a platform IPC helper`,
				);
				process.exitCode = 1;
			}
		}
		for (const child of Object.values(node)) visit(child);
	}
	visit(parseSync(path, source).program);
}
