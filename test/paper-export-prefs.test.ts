import { describe, expect, it } from "vitest";
import {
	DEFAULT_PAPER_EXPORT_PREFS,
	loadPaperExportPrefs,
	quickCopyOrder,
	savePaperExportPrefs,
} from "@/lib/paper/export-prefs";
import type { StorageLike } from "@/lib/platform/storage";

function memoryStorage(
	initial: Record<string, string> = {},
): StorageLike & { data: Map<string, string> } {
	const data = new Map(Object.entries(initial));
	return {
		data,
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => void data.set(key, value),
		removeItem: (key: string) => void data.delete(key),
	};
}

describe("paper export prefs", () => {
	it("returns defaults when storage is empty", () => {
		expect(loadPaperExportPrefs()).toEqual(DEFAULT_PAPER_EXPORT_PREFS);
		expect(quickCopyOrder(loadPaperExportPrefs())[0]).toBe("bibtex");
	});

	it("persists partial updates and merges them on read", () => {
		const storage = memoryStorage();
		savePaperExportPrefs({ panelStyle: "gbt7714", quickCopy: "mla" }, storage);
		expect(loadPaperExportPrefs(storage)).toEqual({
			panelFormat: "bibtex",
			panelStyle: "gbt7714",
			quickCopy: "mla",
		});
	});

	it("falls back to defaults on corrupt or unknown values", () => {
		const storage = memoryStorage({
			"agentero-paper-export-prefs.v1": "not json",
		});
		expect(loadPaperExportPrefs(storage)).toEqual(DEFAULT_PAPER_EXPORT_PREFS);

		const storage2 = memoryStorage({
			"agentero-paper-export-prefs.v1": JSON.stringify({
				panelFormat: "ris",
				panelStyle: "ieee",
				quickCopy: "unknown",
			}),
		});
		expect(loadPaperExportPrefs(storage2)).toEqual(DEFAULT_PAPER_EXPORT_PREFS);
	});

	it("orders quick-copy formats with the last-used one first", () => {
		const prefs = {
			panelFormat: "text" as const,
			panelStyle: "apa" as const,
			quickCopy: "gbt7714" as const,
		};
		expect(quickCopyOrder(prefs)).toEqual(["gbt7714", "bibtex", "apa", "mla"]);
		expect(quickCopyOrder(prefs)).toHaveLength(4);
	});
});
