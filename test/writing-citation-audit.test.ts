import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { parseBibEntries } from "@/lib/bibtex/parse";
import { paperTaskLabel } from "@/lib/jobs/task-label";
import { texCiteKeys } from "@/lib/tex/source";
import {
	bibEntryKeySpan,
	citationAuditLintSource,
} from "@/lib/workspace/tex/citation-audit-lint";
import {
	auditAlertCount,
	citationAuditStore,
	formatCheckIssueMessage,
	isRetryableCheckEntry,
	isUnconfirmedEntry,
	resetCitationAuditStore,
	type WritingAudit,
} from "@/lib/writing/citation-audit";

function fakeView(doc: string): EditorView {
	const state = EditorState.create({ doc });
	return { state } as unknown as EditorView;
}

describe("texCiteKeys", () => {
	it("extracts standard, natbib, BibLaTeX, nested optional args, and multi-cite keys", () => {
		const src = [
			"See \\cite{a, b} and \\citep[e.g., see \\textcite[p.~1]{inner}]{c}.",
			"Also \\parencites(See)(all)[p.1]{d}[p.2]{e, f}.",
			"Linebreak \\\\cite{notacite} is ignored, and \\nocite{*} skips wildcard while \\nocite{keep} stays.",
		].join("\n");
		const hits = texCiteKeys(src);
		expect(hits.map((h) => h.key)).toEqual([
			"a",
			"b",
			"c",
			"d",
			"e",
			"f",
			"keep",
		]);
		for (const hit of hits) {
			expect(src.slice(hit.from, hit.to)).toBe(hit.key);
		}
	});
});

describe("bibEntryKeySpan & citationAuditLintSource", () => {
	afterEach(() => {
		resetCitationAuditStore();
	});

	it("underlines the BibTeX key after '{', never a substring of '@article'", () => {
		const doc = "@article{art, title={Test}}\n";
		const entries = parseBibEntries(doc);
		const state = EditorState.create({ doc });
		const span = bibEntryKeySpan(state.doc, doc, entries[0]);
		expect(doc.slice(span.from, span.to)).toBe("art");
		expect(span.from).toBe(doc.indexOf("{") + 1);
	});

	it("preserves warning severity and exact line for duplicate keys, and underlines missing cite keys in .tex", () => {
		const audit: WritingAudit = {
			texPath: "thesis/demo/main.tex",
			projectPath: "thesis/demo",
			standaloneBib: false,
			citations: [
				{
					id: "cite-dup",
					rawKey: "dup",
					metadata: { title: "Dup Paper" },
					source: "bib",
					status: "resolved",
				},
				{
					id: "cite-good",
					rawKey: "good",
					metadata: { title: "Good Paper" },
					source: "bib",
					status: "resolved",
				},
			],
			sidecar: {
				schemaVersion: 1,
				generatedAt: "2026-12-25T00:00:00Z",
				summary: { total: 2, verified: 1, minor: 1, major: 0, failed: 0 },
				entries: [
					{ citationId: "cite-good", status: "verified" },
					{
						citationId: "cite-dup",
						status: "minor",
						issues: [{ field: "year", message: "year mismatch" }],
					},
				],
			},
			structure: [
				{
					kind: "duplicate-key",
					severity: "warning",
					key: "dup",
					message: "duplicate",
					path: "thesis/demo/refs.bib",
					line: 2,
				},
			],
			entrySites: [
				{ key: "dup", path: "thesis/demo/refs.bib", line: 1 },
				{ key: "good", path: "thesis/demo/refs.bib", line: 3 },
			],
		};

		citationAuditStore.setState({
			vaultPath: "/vault",
			texPath: "thesis/demo/main.tex",
			audit,
			loading: false,
			checkJob: null,
		});

		const bibText = [
			"@article{dup, title={First}}",
			"@article{dup, title={Second}}",
			"@article{good, title={Good}}",
		].join("\n");
		const bibDiags = citationAuditLintSource("/vault/thesis/demo/refs.bib")(
			fakeView(bibText),
		);
		const dupDiag = bibDiags.find((d) =>
			bibText.slice(0, d.from).includes("\n"),
		);
		expect(dupDiag?.severity).toBe("warning");
		expect(bibText.slice(dupDiag?.from ?? 0, dupDiag?.to ?? 0)).toBe("dup");

		const texText = "We cite \\cite{dup, good, missing} here.\n";
		const texDiags = citationAuditLintSource("/vault/thesis/demo/main.tex")(
			fakeView(texText),
		);
		const underlined = texDiags.map((d) => texText.slice(d.from, d.to));
		expect(underlined).toEqual(["missing"]);
	});

	it("supports standalone .bib linting without matching sibling files", () => {
		const audit: WritingAudit = {
			texPath: "notes/refs.bib",
			projectPath: "notes",
			standaloneBib: true,
			citations: [
				{
					id: "cite-bad",
					rawKey: "bad",
					metadata: { title: "Bad" },
					source: "bib",
					status: "resolved",
				},
			],
			sidecar: {
				schemaVersion: 1,
				generatedAt: "2026-12-25T00:00:00Z",
				summary: { total: 1, verified: 0, minor: 0, major: 1, failed: 0 },
				entries: [
					{
						citationId: "cite-bad",
						status: "major",
						issues: [{ field: "not-found", message: "not found" }],
					},
				],
			},
			structure: [],
			entrySites: [{ key: "bad", path: "notes/refs.bib", line: 1 }],
		};

		citationAuditStore.setState({
			vaultPath: "/vault",
			texPath: "notes/refs.bib",
			audit,
			loading: false,
			checkJob: null,
		});

		const bibDiags = citationAuditLintSource("/vault/notes/refs.bib")(
			fakeView("@article{bad, title={Bad}}\n"),
		);
		expect(bibDiags).toHaveLength(1);
		expect(bibDiags[0]?.severity).toBe("error");

		const otherDiags = citationAuditLintSource("/vault/notes/other.bib")(
			fakeView("@article{bad, title={Bad}}\n"),
		);
		expect(otherDiags).toHaveLength(0);
	});
});

describe("auditAlertCount, entry helpers & paperTaskLabel for writing targets", () => {
	it("counts key errors/warnings and reference drift/major while excluding unused entries", () => {
		const audit: WritingAudit = {
			texPath: "thesis/icml/main.tex",
			projectPath: "thesis/icml",
			standaloneBib: false,
			citations: [],
			sidecar: {
				schemaVersion: 1,
				generatedAt: "2026-12-25T00:00:00Z",
				summary: { total: 4, verified: 1, minor: 1, major: 1, failed: 1 },
			},
			structure: [
				{
					kind: "missing-key",
					severity: "error",
					key: "a",
					message: "m",
					path: "thesis/icml/main.tex",
					line: 1,
				},
				{
					kind: "duplicate-key",
					severity: "warning",
					key: "b",
					message: "m",
					path: "thesis/icml/refs.bib",
					line: 2,
				},
				{
					kind: "unused-entry",
					severity: "info",
					key: "c",
					message: "m",
					path: "thesis/icml/refs.bib",
					line: 3,
				},
			],
			entrySites: [],
		};
		expect(auditAlertCount(audit)).toBe(4);
	});

	it("distinguishes unconfirmed author mismatches from retryable lookup errors", () => {
		const unconfirmed = {
			citationId: "c1",
			status: "error" as const,
			issues: [{ field: "unconfirmed", message: "different authors" }],
		};
		const throttled = {
			citationId: "c2",
			status: "error" as const,
			issues: [{ field: "error", message: "429 rate limit" }],
		};
		expect(isUnconfirmedEntry(unconfirmed)).toBe(true);
		expect(isRetryableCheckEntry(unconfirmed)).toBe(false);
		expect(isUnconfirmedEntry(throttled)).toBe(false);
		expect(isRetryableCheckEntry(throttled)).toBe(true);
	});

	it("labels thesis projects and standalone .bib files cleanly", () => {
		expect(paperTaskLabel("thesis/icml2026/main.tex")).toBe("icml2026");
		expect(paperTaskLabel("thesis/draft.tex")).toBe("draft.tex");
		expect(paperTaskLabel("notes/refs.bib")).toBe("refs.bib");
		expect(paperTaskLabel("thesis")).toBeUndefined();
	});

	it("localizes structured check issues and falls back to raw message when uncoded", () => {
		const tZh = i18n.getFixedT("zh-CN", "citationAudit");
		expect(
			formatCheckIssueMessage(tZh, {
				field: "not-found",
				code: "not_found_partial",
				params: { checked: "Crossref, arXiv", throttled: "OpenAlex" },
				message: "fallback message",
			}),
		).toContain("Crossref, arXiv");
		expect(
			formatCheckIssueMessage(tZh, {
				field: "url",
				code: "web_http_not_found",
				params: { kind: "blog", status: "404" },
				message: "fallback",
			}),
		).toContain("博客");
		expect(
			formatCheckIssueMessage(tZh, {
				field: "error",
				message: "legacy raw message",
			}),
		).toBe("legacy raw message");
	});
});
