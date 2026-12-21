// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@/app/bootstrap/i18n";
import type { CellT } from "@/components/library/library-row-utils";
import { LibraryTableHeader } from "@/components/library/library-table-header";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { LibraryColumnPref, LibraryDateFormat } from "@/lib/settings";
import type { EasyScholarRankId } from "@/lib/settings/easy-scholar-ranks";

const columns: LibraryColumnPref[] = [
	{ key: "title", visible: true },
	{ key: "date", visible: true },
	{ key: "publication", visible: true },
	{ key: "citations", visible: true },
];
const translate = i18n.getFixedT("en", "sidebar") as unknown as CellT;
const noop = () => {};
const onRefreshCitations = vi.fn();
let container: HTMLDivElement;
let root: Root;
let header: HTMLButtonElement;

function Fixture() {
	const [ranks, setRanks] = useState<EasyScholarRankId[]>(["if", "if5", "jci"]);
	const [dateFormat, setDateFormat] = useState<LibraryDateFormat>("full");
	return createElement(
		TooltipProvider,
		null,
		createElement(
			"table",
			null,
			createElement(LibraryTableHeader, {
				t: translate,
				columns,
				visibleColumns: columns,
				sortKey: "title",
				sortDir: "asc",
				onSort: noop,
				searchEnabled: false,
				inputValue: "",
				onInputChange: noop,
				canSyncPublication: false,
				onSyncPublication: noop,
				canRefreshCitations: true,
				onRefreshCitations,
				easyScholarRanks: ranks,
				onEasyScholarRanksChange: setRanks,
				availableTags: [],
				tagFilterSet: new Set(),
				tagFilterActive: false,
				onToggleTagFilter: noop,
				onClearTagFilter: noop,
				canCustomizeColumns: true,
				onToggleColumn: noop,
				dateFormat,
				onDateFormatChange: setDateFormat,
				progressShowText: false,
				onProgressShowTextChange: noop,
				onResetColumns: noop,
				onColumnReorder: noop,
				onColumnResize: noop,
				showSelection: false,
				allSelected: false,
				someSelected: false,
				onToggleAll: noop,
			}),
		),
	);
}

async function press(key: string, modifiers: KeyboardEventInit = {}) {
	await act(async () => {
		document.activeElement?.dispatchEvent(
			new KeyboardEvent("keydown", {
				key,
				bubbles: true,
				cancelable: true,
				...modifiers,
			}),
		);
	});
	await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

function expectFocus(label: string, role: string, checked?: boolean) {
	const focused = document.activeElement;
	expect(focused?.textContent?.trim()).toBe(label);
	expect(focused?.getAttribute("role")).toBe(role);
	if (checked !== undefined) {
		expect(focused?.getAttribute("aria-checked")).toBe(String(checked));
	}
}

beforeEach(async () => {
	onRefreshCitations.mockReset();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	await act(async () => root.render(createElement(Fixture)));
	const button = container.querySelector<HTMLButtonElement>("th button");
	if (!button) throw new Error("Library header is missing");
	header = button;
	await act(async () => header.focus());
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

it("navigates from the column menu to venue metrics, toggles and reorders them, and restores focus", async () => {
	await act(async () => {
		header.dispatchEvent(
			new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
		);
	});
	await press("ArrowDown");
	await press("ArrowDown");
	expectFocus("Venue", "menuitem");
	await press("ArrowRight");
	expectFocus("Show column", "menuitemcheckbox", true);
	await press("ArrowDown");
	expectFocus("IF", "menuitemcheckbox", true);
	await press("ArrowDown");
	expectFocus("IF5", "menuitemcheckbox", true);
	await press("ArrowDown");
	expectFocus("JCI", "menuitemcheckbox", true);
	await press(" ");
	expectFocus("JCI", "menuitemcheckbox", false);
	await press("Enter");
	expectFocus("JCI", "menuitemcheckbox", true);
	await press("ArrowUp", { altKey: true });
	await press("ArrowUp", { altKey: true });
	expectFocus("JCI", "menuitemcheckbox", true);
	await press("ArrowDown");
	expectFocus("IF", "menuitemcheckbox", true);
	await press("ArrowDown", { altKey: true });
	expectFocus("IF", "menuitemcheckbox", true);
	await press("ArrowUp");
	expectFocus("IF5", "menuitemcheckbox", true);
	await press("ArrowLeft");
	expectFocus("Venue", "menuitem");
	await press("ArrowRight");
	await press("End");
	expectFocus("Reset to defaults", "menuitem");
	await press("Enter");
	expectFocus("IF", "menuitemcheckbox", true);
	await press("Escape");
	expect(document.activeElement).toBe(header);
});

it.each([
	["F10", { shiftKey: true }],
	["ContextMenu", {}],
] as const)(
	"opens the header menu with %s and retains the date format radios",
	async (key, modifiers) => {
		await press(key, modifiers);
		expectFocus("Date", "menuitem");
		await press("ArrowRight");
		await press("ArrowDown");
		expectFocus("Full date", "menuitemradio", true);
		await press("ArrowDown");
		await press("Enter");
		expectFocus("Year only", "menuitemradio", true);
		await press("Escape");
		expect(document.activeElement).toBe(header);
	},
);

it("keeps refresh citations inside the citations column submenu", async () => {
	await act(async () => {
		header.dispatchEvent(
			new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
		);
	});
	await press("ArrowDown");
	await press("ArrowDown");
	await press("ArrowDown");
	expectFocus("Citations", "menuitem");
	await press("ArrowRight");
	expectFocus("Show column", "menuitemcheckbox", true);
	const citationsMenu = document.activeElement?.closest('[role="menu"]');
	expect(citationsMenu?.textContent).not.toContain("Venue metrics");
	expect(citationsMenu?.textContent).not.toContain("Date format");
	await press("ArrowDown");
	expectFocus("Refresh citations", "menuitem");
	await press("Enter");
	expect(onRefreshCitations).toHaveBeenCalledTimes(1);
});
