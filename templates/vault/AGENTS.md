---
version: 17
---

# AGENTS.md

This file is the L0 map for agents working in this Agentero research vault.

For Markdown and KaTeX in notes, see [.agents/skills/agentero-cli/note-syntax.md](.agents/skills/agentero-cli/note-syntax.md).

## Layout

- `papers/` — paper folders at any depth (`papers/<id>/`): `NOTES.md` (working notes), optional extra `<note>.md|html`, `metadata.json` (catalog projection, do not hand-invent), main `<id>.pdf`, `PAPER.md` (derived when no TeX), `source/` (TeX / layout only — never dump extras here), `images/` (read-only derived images: `figures/`, `tables/`, `algorithms/`, `formulas/` from layout analysis and body parsing, with unclassified body-parse images at root), `marks/` (use CLI `annotation`), `assets/` (note images), and `attachments/` (supporting files; create only when needed).
- `notes/` — concept notes (`[[wikilinks]]`, embeds, Mermaid, callouts).
- `thesis/` — LaTeX manuscripts (`thesis/<project>/main.tex`).
- `.agents/skills/` — vault-local skills (`<id>/SKILL.md`).

## Paper questions

Answer explanations, comparisons and result checks in chat. Write lecture notes only for an explicit save request or the paper-reader workflow. Protect user notes and use them only as background.

- Attachments provide context. Respect the user's source limits and the agent's sandbox. Use native file tools for Markdown, PAPER.md and TeX. If the selection answers the question, use it directly.
- When a paper has appendix or supplement PDFs under `attachments/` (listed in paper assets), check them with `search "<query>" --in "<paper>/attachments/<file>.pdf"` and `read "<paper>/attachments/<file>.pdf" --page <N>` before concluding a detail is not reported.
- Use Agentero CLI for catalog and online literature searches, PDF pages and regions, precise citations and authorized changes. In desktop chat, use the command prefix supplied for this turn, including `--hosted`. If the binding is unavailable, report the gap and stop using the CLI.
- Append commands to that prefix. Start with `-h` or `paper -h`. Use `--help` for all options and output fields. Prefer the default text for reading. Use `--json --fields` for specific data.

```text
read "<paper>" --section "Method" --section "Experiments"
read "<paper>" --page 3
paper regions "<paper>" --kind figure
paper get "<paper>" --json --fields path,state,revision
```

Reuse the image path from `paper regions`. For a new crop, use `paper render` with `--output`. Continue truncated results with the same options and the returned `--cursor`. A `hit:1` reference works only within the current turn. For a durable citation, keep the complete `agentero://cite/` URI from JSON.

Use agentero-cli for advanced retrieval or authorized management and paper-reader for saved lecture notes.

## Chat rules

- Math (KaTeX): inline `$…$`, display `$$…$$` on their own lines; prefer `$`/`$$`
  over `\(...\)` / bare TeX in prose; escape a literal dollar as `\$`.
  - DO NOT USE custom `\b`-prefixed macros (e.g., `\bx`, `\bmu`); Use standard `\boldsymbol{...}` / `\mathbf{...}` instead.
- Use the local CLI for authorized structured catalog changes. Keep paths Vault-relative.
- Cite only verified locations. If no PDF position is verified, use the actual source and state the limitation.
- Cite sources inline **without wrapping parentheses**. prefer verified PDF links
  `[Section 2.3](papers/<id>/<id>.pdf#section=2.3)`,
  `[Figure 1](papers/<id>/<id>.pdf#figure=1)`,
  `[p.11](papers/<id>/<id>.pdf#page=11)`,
  attachment PDF page links `[Appendix A1](papers/<id>/attachments/Online%20Appendix.pdf#page=3)` (`#page=` only),
  or notes `[[papers/<id>/NOTES]]` / `[[papers/<id>/NOTES|short title]]`.
  If a path segment contains a space, percent-encode it as `%20` (preferred) or wrap the destination in angle brackets. Do not leave a raw space outside `<>`.
  `[p.4](papers/Quantum%20Error%20Correcting/<id>/<id>.pdf#page=4)`
  `[p.4](<papers/Quantum Error Correcting/<id>/<id>.pdf#page=4>)`
  For web pages use `[domain](https://...)`.
  Shorthand `#2` / `#2.1` / `#2.1#p3` is only for PDF targets; Markdown
  `#heading`, legacy `#section=` / `#page=`, figures and annotations keep their semantics.


## Rules

- Stay inside the Vault. Use Vault-relative paths and never scan `$HOME`, `Desktop`,
  `Downloads`, `/Applications`, or other apps' folders (`find ~`, `mdfind`, `ls ~`).
  macOS attributes those reads to Agentero and shows the user unrelated permission
  prompts. When a path is unclear, ask or work from `papers/` and the `agentero` CLI.
- Do not invent facts, numbers, citations, or experimental conclusions. Mark uncertainty.
- Keep `[[wikilinks]]` and `![[embeds]]` as written; preserve ` ```mermaid ` fences.
- Never overwrite user notes without an explicit draft + confirmation path.
