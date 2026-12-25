/**
 * Citation-audit squiggles for the manuscript being written:
 * - `.bib` entries underline on Tier-1 drift/major findings and duplicate/uncited keys
 * - `\cite{key}` arguments underline on missing keys and contradicted claims
 *
 * Findings come from the shared audit snapshot, while spans are recomputed from
 * the live buffer so underlines track typing cleanly.
 */
import type { Diagnostic } from "@codemirror/lint";
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import i18n from "@/i18n";
import { type BibEntry, parseBibEntries } from "@/lib/bibtex/parse";
import { normalizeRelPath, toVaultRelative } from "@/lib/core/path";
import { texCiteKeys, texSourceCode } from "@/lib/tex/source";
import {
	citationAuditStore,
	structureFindingMessage,
	type WritingAudit,
} from "@/lib/writing/citation-audit";

/** The shared audit snapshot when it covers `path`, else null. */
function auditFor(path: string): { audit: WritingAudit; rel: string } | null {
	const { vaultPath, audit } = citationAuditStore.getState();
	if (!vaultPath || !audit) return null;
	const rel = normalizeRelPath(toVaultRelative(vaultPath, path));
	if (!rel) return null;
	const relLower = rel.toLowerCase();
	const targetLower = normalizeRelPath(audit.texPath).toLowerCase();
	if (relLower === targetLower) return { audit, rel };
	if (audit.standaloneBib) return null;
	const projectLower = normalizeRelPath(audit.projectPath).toLowerCase();
	if (!projectLower) {
		return !relLower.includes("/") ? { audit, rel } : null;
	}
	return relLower.startsWith(`${projectLower}/`) ? { audit, rel } : null;
}

function span(doc: Text, from: number, to: number) {
	const start = Math.max(0, Math.min(from, doc.length));
	return { from: start, to: Math.max(start, Math.min(to, doc.length)) };
}

/**
 * Underline the citation key itself (after `{` or `(`), never matching a
 * substring inside the `@article` entry type token.
 */
export function bibEntryKeySpan(
	doc: Text,
	source: string,
	entry: BibEntry,
): { from: number; to: number } {
	const brace = source.indexOf("{", entry.from);
	const paren = source.indexOf("(", entry.from);
	const opener =
		brace >= 0 && brace < entry.to && (paren < 0 || brace < paren)
			? brace
			: paren >= 0 && paren < entry.to
				? paren
				: entry.from;
	const searchFrom = opener > entry.from ? opener + 1 : entry.from;
	const at = source.indexOf(entry.key, searchFrom);
	const from = at >= 0 && at < entry.to ? at : entry.from;
	return span(doc, from, from + entry.key.length);
}

function bibDiagnostics(
	view: EditorView,
	audit: WritingAudit,
	rel: string,
): Diagnostic[] {
	const source = view.state.doc.toString();
	const entriesByKey = new Map<string, BibEntry[]>();
	for (const entry of parseBibEntries(source)) {
		const lower = entry.key.toLowerCase();
		const list = entriesByKey.get(lower);
		if (list) list.push(entry);
		else entriesByKey.set(lower, [entry]);
	}
	const rawKeyById = new Map(
		audit.citations.map((citation) => [
			citation.id,
			citation.rawKey?.toLowerCase() ?? "",
		]),
	);
	const t = i18n.getFixedT(null, "citationAudit");
	const relLower = rel.toLowerCase();
	const out: Diagnostic[] = [];

	for (const finding of audit.structure) {
		if (normalizeRelPath(finding.path).toLowerCase() !== relLower) continue;
		if (finding.kind !== "duplicate-key" && finding.kind !== "unused-entry")
			continue;
		const occurrences = entriesByKey.get(finding.key.toLowerCase());
		if (!occurrences?.length) continue;
		// For duplicate keys, prefer the occurrence on the reported line so the
		// exact duplicate definition gets underlined instead of the first entry.
		const target =
			finding.kind === "duplicate-key"
				? (occurrences.find(
						(candidate) =>
							view.state.doc.lineAt(candidate.from).number === finding.line,
					) ?? occurrences[occurrences.length - 1])
				: occurrences[0];
		if (!target) continue;
		const severity: Diagnostic["severity"] =
			finding.severity === "error"
				? "error"
				: finding.severity === "warning"
					? "warning"
					: "info";
		out.push({
			...bibEntryKeySpan(view.state.doc, source, target),
			severity,
			message: structureFindingMessage(t, finding),
			source: "citation-audit",
		});
	}

	for (const entry of audit.sidecar?.entries ?? []) {
		if (entry.status !== "major" && entry.status !== "minor") continue;
		const key = rawKeyById.get(entry.citationId);
		const bib = key ? entriesByKey.get(key)?.[0] : undefined;
		if (!bib) continue;
		const issues = (entry.issues ?? [])
			.map((issue) => issue.message)
			.join("\n");
		out.push({
			...bibEntryKeySpan(view.state.doc, source, bib),
			severity: entry.status === "major" ? "error" : "warning",
			message: issues || t(`checkFlag.${entry.status}`),
			source: "citation-audit",
		});
	}
	return out;
}

function texDiagnostics(
	view: EditorView,
	audit: WritingAudit,
	rel: string,
): Diagnostic[] {
	const source = view.state.doc.toString();
	const rawKeyById = new Map(
		audit.citations.map((citation) => [
			citation.id,
			citation.rawKey?.toLowerCase() ?? "",
		]),
	);
	const known = new Set(
		audit.citations
			.map((citation) => citation.rawKey?.toLowerCase())
			.filter((key): key is string => Boolean(key)),
	);
	const relLower = rel.toLowerCase();
	// Scope contradicted claims by `(line, citationKey)` so an innocent sibling
	// citation on the same line is never underlined.
	const contradictedByLine = new Map<number, Set<string>>();
	for (const claim of audit.sidecar?.claims ?? []) {
		if (
			claim.verdict !== "contradicted" ||
			!claim.path ||
			!claim.line ||
			normalizeRelPath(claim.path).toLowerCase() !== relLower
		) {
			continue;
		}
		const citedKey = rawKeyById.get(claim.citationId);
		if (!citedKey) continue;
		let keys = contradictedByLine.get(claim.line);
		if (!keys) {
			keys = new Set();
			contradictedByLine.set(claim.line, keys);
		}
		keys.add(citedKey);
	}

	const out: Diagnostic[] = [];
	for (const key of texCiteKeys(texSourceCode(source))) {
		const at = span(view.state.doc, key.from, key.to);
		const keyLower = key.key.toLowerCase();
		if (!known.has(keyLower)) {
			out.push({
				...at,
				severity: "error",
				message: i18n.t("citationAudit:lintMissingKey", { key: key.key }),
				source: "citation-audit",
			});
			continue;
		}
		const lineNum = view.state.doc.lineAt(key.from).number;
		if (contradictedByLine.get(lineNum)?.has(keyLower)) {
			out.push({
				...at,
				severity: "error",
				message: i18n.t("citationAudit:lintContradicted"),
				source: "citation-audit",
			});
		}
	}
	return out;
}

/**
 * CodeMirror lint source for one `.tex` or `.bib` buffer. Silent when no
 * writing audit covers it, so papers being read or unrelated files stay clean.
 */
export function citationAuditLintSource(
	path: string,
): (view: EditorView) => Diagnostic[] {
	return (view) => {
		const scoped = auditFor(path);
		if (!scoped) return [];
		return /\.bib$/i.test(scoped.rel)
			? bibDiagnostics(view, scoped.audit, scoped.rel)
			: texDiagnostics(view, scoped.audit, scoped.rel);
	};
}
