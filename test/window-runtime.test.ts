import { describe, expect, it } from "vitest";
import {
	resolveWindowKind,
	resolveWindowRuntime,
} from "@/lib/shell/window-runtime";

describe("window runtime resolution", () => {
	it("resolves all 5 window kinds deterministically", () => {
		expect(resolveWindowKind("", false)).toBe("desktop-main");
		expect(resolveWindowKind("", true)).toBe("mobile");
		expect(resolveWindowKind("?window=settings", false)).toBe("settings");
		expect(resolveWindowKind("?window=feature&view=agent", false)).toBe(
			"feature",
		);
		expect(resolveWindowKind("?window=doc&path=%2Ftmp%2Fa.pdf", false)).toBe(
			"doc",
		);
	});

	it("disables desktop-only services and providers on mobile while keeping PdfEngineHost", () => {
		const mobile = resolveWindowRuntime("", true);
		expect(mobile).toEqual({
			kind: "mobile",
			needsVaultRestore: false,
			needsChromeLayout: false,
			needsWorkspaceLayout: false,
			needsPdfEngine: true,
			needsEditorDnd: false,
			needsHintMode: false,
			needsStartupServices: false,
			needsSelectionChat: false,
			needsChangelog: false,
		});
	});

	it("does not restore LAST_VAULT_KEY or workspace layout on popouts", () => {
		const doc = resolveWindowRuntime("?window=doc&path=a.md", false);
		expect(doc.needsVaultRestore).toBe(false);
		expect(doc.needsChromeLayout).toBe(false);
		expect(doc.needsWorkspaceLayout).toBe(false);
		expect(doc.needsPdfEngine).toBe(true);
		expect(doc.needsEditorDnd).toBe(true);
		expect(doc.needsHintMode).toBe(true);
		expect(doc.needsSelectionChat).toBe(true);
		expect(doc.needsStartupServices).toBe(false);

		const feature = resolveWindowRuntime("?window=feature&view=agent", false);
		expect(feature.needsVaultRestore).toBe(false);
		expect(feature.needsWorkspaceLayout).toBe(false);
		expect(feature.needsPdfEngine).toBe(false);
		expect(feature.needsEditorDnd).toBe(false);
		expect(feature.needsHintMode).toBe(true);
		expect(feature.needsSelectionChat).toBe(true);
	});

	it("enables full desktop capabilities on desktop-main", () => {
		const main = resolveWindowRuntime("", false);
		expect(main.needsVaultRestore).toBe(true);
		expect(main.needsChromeLayout).toBe(true);
		expect(main.needsWorkspaceLayout).toBe(true);
		expect(main.needsPdfEngine).toBe(true);
		expect(main.needsEditorDnd).toBe(true);
		expect(main.needsStartupServices).toBe(true);
		expect(main.needsSelectionChat).toBe(true);
		expect(main.needsChangelog).toBe(true);
		// App.tsx mounts HintModeProvider internally.
		expect(main.needsHintMode).toBe(false);
	});
});
