/**
 * Typed IPC for the embedded terminal.
 *
 * PTY output crosses the boundary as base64 because Tauri's typed command
 * envelope is JSON; 16 KiB chunks keep the decode cost negligible while the
 * Rust side's bounded queue provides the real backpressure.
 */

import type {
	TerminalChunk,
	TerminalSpawnArgs,
	TerminalSpawnResult,
} from "@/generated/bindings";
import { commands } from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";

const DESKTOP_ONLY = "The terminal requires the desktop app.";

export function spawnTerminal(
	args: TerminalSpawnArgs,
): Promise<TerminalSpawnResult> {
	return callCommand(() => commands.terminalSpawn(args), {
		desktopOnly: DESKTOP_ONLY,
	});
}

export function readTerminal(id: string): Promise<TerminalChunk> {
	return callCommand(() => commands.terminalRead(id), {
		desktopOnly: DESKTOP_ONLY,
	});
}

export function writeTerminal(id: string, data: string): Promise<null> {
	return callCommand(() => commands.terminalWrite(id, data), {
		desktopOnly: DESKTOP_ONLY,
	});
}

export function resizeTerminal(
	id: string,
	cols: number,
	rows: number,
): Promise<null> {
	return callCommand(() => commands.terminalResize(id, cols, rows), {
		desktopOnly: DESKTOP_ONLY,
	});
}

export function killTerminal(id: string): Promise<null> {
	return callCommand(() => commands.terminalKill(id), {
		desktopOnly: DESKTOP_ONLY,
	});
}

/** Decode one base64 chunk into the bytes xterm's UTF-8 parser expects. */
export function decodeTerminalData(data: string): Uint8Array {
	const binary = atob(data);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}
