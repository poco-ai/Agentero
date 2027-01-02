// Guard IPC calls and event subscriptions:
// 1. All fallible generated `commands.*` calls must go through a platform IPC helper.
// 2. Direct `events.<name>.listen(...)` calls are banned — use `listenEventSafe`
//    / `listenWindowEventSafe` / `useTauriEvent`.
// 3. Events emitted via Rust `emit_window` (and never `emit_global`) must bind
//    via window-scoped `listenWindowEventSafe(...)` or `useTauriEvent(..., { scope: "window" })`.
import { globSync, readFileSync } from "node:fs";
import { parseSync } from "vite";

const bindings = readFileSync("src/generated/bindings.ts", "utf8");
const fallible = new Set(
	[...bindings.matchAll(/^\s*(\w+): .*=> typedError</gm)].map((m) => m[1]),
);
if (!fallible.size) throw new Error("No typed IPC commands found");

// Map Rust event struct name -> specta event_name wire string.
const structToEventName = new Map();
for (const path of globSync("src-tauri/src/**/*.rs")) {
	const rs = readFileSync(path, "utf8");
	for (const m of rs.matchAll(
		/#\[tauri_specta\(event_name\s*=\s*"([^"]+)"\)\][\s\S]{0,200}?pub struct (\w+)/g,
	)) {
		structToEventName.set(m[2], m[1]);
	}
}

// Identify event names emitted via emit_window and NOT emit_global.
const emitWindowNames = new Set();
const emitGlobalNames = new Set();
for (const path of globSync("src-tauri/src/**/*.rs")) {
	if (path.endsWith("events_contract.rs")) continue;
	const rs = readFileSync(path, "utf8");
	for (const m of rs.matchAll(
		/emit_window\s*\([\s\S]{0,240}?&\s*(?:[\w:]+::)?(\w+Event|\w+Evt)\b/g,
	)) {
		const wire = structToEventName.get(m[1]);
		if (wire) emitWindowNames.add(wire);
	}
	for (const m of rs.matchAll(
		/emit_global\s*\([\s\S]{0,240}?&\s*(?:[\w:]+::)?(\w+Event|\w+Evt)\b/g,
	)) {
		const wire = structToEventName.get(m[1]);
		if (wire) emitGlobalNames.add(wire);
	}
}

// Map generated bindings `events.<prop>` -> wire event name.
const propToEventName = new Map();
const eventsBlock = bindings.match(/export const events = \{([\s\S]*?)\};/);
if (eventsBlock) {
	for (const m of eventsBlock[1].matchAll(
		/^\s*(\w+):\s*makeEvent<[^>]*>\("([^"]+)"\)/gm,
	)) {
		propToEventName.set(m[1], m[2]);
	}
}
const windowOnlyProps = new Set();
for (const [prop, wire] of propToEventName) {
	if (emitWindowNames.has(wire) && !emitGlobalNames.has(wire)) {
		windowOnlyProps.add(prop);
	}
}
if (!windowOnlyProps.size) {
	throw new Error(
		"Failed to extract emit_window-only events from Rust/bindings",
	);
}

function lineOf(source, pos) {
	return source.slice(0, pos).split("\n").length;
}

function isWindowScopeOption(arg) {
	if (!arg || arg.type !== "ObjectExpression") return false;
	return arg.properties.some(
		(prop) =>
			(prop.key?.name === "scope" || prop.key?.value === "scope") &&
			prop.value?.value === "window",
	);
}

for (const path of globSync("src/**/*.{ts,tsx}")) {
	const source = readFileSync(path, "utf8");
	const hasCommands =
		source.includes("commands") && source.includes("generated/bindings");
	const hasEvents =
		source.includes("events") && source.includes("generated/bindings");
	if (!hasCommands && !hasEvents) continue;

	const program = parseSync(path, source).program;
	function visit(node) {
		if (!node || typeof node !== "object") return;
		if (node.type === "CallExpression") {
			const { callee } = node;
			if (
				hasCommands &&
				["callCommand", "callCommandResult", "fireCommand"].includes(
					callee.name,
				)
			) {
				// Intentional wrapper around fallible `commands.*`.
				return;
			}
			if (
				hasCommands &&
				callee.object?.name === "commands" &&
				fallible.has(callee.property?.name)
			) {
				console.error(
					`${path}:${lineOf(source, node.start)} wrap ${callee.property.name} with a platform IPC helper`,
				);
				process.exitCode = 1;
			}
			if (
				hasEvents &&
				callee.type === "MemberExpression" &&
				callee.property?.name === "listen" &&
				callee.object?.type === "MemberExpression" &&
				callee.object.object?.name === "events"
			) {
				console.error(
					`${path}:${lineOf(source, node.start)} use listenEventSafe / listenWindowEventSafe instead of raw events.${callee.object.property?.name}.listen()`,
				);
				process.exitCode = 1;
			}
			if (hasEvents && callee.name === "listenEventSafe") {
				const first = node.arguments?.[0];
				const prop =
					first?.type === "MemberExpression" && first.object?.name === "events"
						? first.property?.name
						: undefined;
				if (prop && windowOnlyProps.has(prop)) {
					console.error(
						`${path}:${lineOf(source, node.start)} events.${prop} is emitted via emit_window — use listenWindowEventSafe instead of listenEventSafe`,
					);
					process.exitCode = 1;
				}
			}
			if (hasEvents && callee.name === "useTauriEvent") {
				const first = node.arguments?.[0];
				const prop =
					first?.type === "MemberExpression" && first.object?.name === "events"
						? first.property?.name
						: undefined;
				if (
					prop &&
					windowOnlyProps.has(prop) &&
					!isWindowScopeOption(node.arguments?.[2])
				) {
					console.error(
						`${path}:${lineOf(source, node.start)} events.${prop} is emitted via emit_window — pass { scope: "window" } to useTauriEvent`,
					);
					process.exitCode = 1;
				}
			}
		}
		for (const child of Object.values(node)) visit(child);
	}
	visit(program);
}
