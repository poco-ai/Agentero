---
version: 10
---

# AGENTS.md

This file is the L0 map for agents working in this Agentero research vault.

For Markdown and KaTeX in notes, see [.agents/skills/agentero-cli/note-syntax.md](.agents/skills/agentero-cli/note-syntax.md).

## Layout

- `papers/` — paper folders at any depth (`papers/<id>/`): `NOTES.md` (working notes), optional extra `<note>.md|html`, `metadata.json` (catalog projection, do not hand-invent), main `<id>.pdf`, `PAPER.md` (derived when no TeX), `source/` (TeX / layout only — never dump extras here), `marks/` (use CLI `mark`), `assets/` (note images), and `attachments/` (supporting files; create only when needed).
- `notes/` — concept notes (`[[wikilinks]]`, embeds, Mermaid, callouts).
- `experiments/` — experiments (`experiments/<slug>/`: `campaign.json`, `results.table.json`, `STUDY.md`, `runs/<run-id>/`) and standalone `*.table.json` tables. Keep legacy `data/` readable; place new tables under `experiments/` and heavy data/checkpoints on remote servers.
- `thesis/` — LaTeX manuscripts (`thesis/<project>/main.tex`).
- `.agents/skills/` — vault-local skills (`<id>/SKILL.md`).

## Paper questions

Answer explanations, comparisons and result checks in chat. Write lecture notes only for an explicit save request or the paper-reader workflow. Protect user notes and use them only as background.

- Desktop evidence turns follow the supplied scope, executable and binding (JSON output is automatic in hosted turns). Use sufficient selections immediately. With expansion unavailable, state any gaps. Never bypass limits by switching tools, downloading or reading files directly.
- When independently authorized, start from the known folder. Prefer TeX, then PAPER.md, then the local PDF. Avoid catalog scans and automatic parsing.
- Append these arguments to the turn executable. Replace `<paper>` with the authorized paper path and `<cite_or_ref>` with a same-turn `read_ref` (e.g. `hit:1`) or the complete unchanged `agentero://cite/` URI.

```text
read "<paper>" --json
read "<paper>" --section "Method" --section "Experiments" --max-chars 6000 --json
read "<paper>" --page 3 --json
search "keyword" --in "<paper>" --kind body --limit 5 --json
read "<cite_or_ref>" --json
help read --json
```

Use `help <group> --json` for compact command discovery (`--full` for the full tree). Use agentero-cli for advanced retrieval or authorized management, paper-reader for saved lecture notes and agentero-experiments for authorized machine or run operations. If a skill is missing, use command-specific help within the granted scope.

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
