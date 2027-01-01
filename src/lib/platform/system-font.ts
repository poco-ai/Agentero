import { commands } from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";

/** Specta types a raw Tauri response as unknown. The desktop transport returns an ArrayBuffer. */
export async function loadSystemCjkFontBytes(): Promise<
	Uint8Array<ArrayBuffer>
> {
	const data = await callCommand(() => commands.exportSystemCjkFont(), {
		fallback: "export_system_cjk_font failed",
	});
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (data instanceof Uint8Array || Array.isArray(data))
		return new Uint8Array(data);
	throw new Error("Invalid system font response");
}
