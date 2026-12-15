---
version: 9
---

# AGENTS.md

This file is the L0 map for agents working in this Agentero research vault.

For Markdown and KaTeX in notes, see [.agents/skills/agentero-cli/note-syntax.md](.agents/skills/agentero-cli/note-syntax.md).

## Layout

- `papers/` — paper folders (any depth). A **paper folder** is the minimal unit:

```text
papers/<id>/
├── NOTES.md          # human / agent working notes
├── <note>.md|html    # extra literature notes / web snapshots (shown in tree)
├── metadata.json     # catalog row projection (do not invent by hand)
├── <id>.pdf          # optional main PDF
├── PAPER.md          # derived body when no TeX (regenerable)
├── source/           # TeX / e-print (do not dump extras here)
├── marks/            # reading annotations (prefer CLI `mark`, not hand-edits)
├── assets/           # images embedded from NOTES.md
└── attachments/      # supporting materials only (supplements, slides, code)
```

  Additional Markdown/HTML notes may live at the paper root (the file tree
  shows them as child rows); everything else belongs in `attachments/`, never
  in `source/`. Create `attachments/` only when adding files. Do not invent
  empty `attachments/` folders.

- `notes/` — free-form concept notes (`[[wikilinks]]`, embeds, Mermaid, callouts).
- `experiments/` — unified experiments workspace. Each experiment lives in
  `experiments/<slug>/`: `campaign.json` (goal, metric, servers, budget),
  `results.table.json` (auto-synced structured table), `STUDY.md` (study
  notes), and `runs/<run-id>/` (`run.json`, `metrics.jsonl`, `RUN.md`).
  Standalone research tables also live under `experiments/` (`*.table.json`).
  Legacy `data/` folders may still exist in older vaults; keep them readable
  and put new tables under `experiments/`.
  Keep heavy model checkpoints and large datasets on remote servers.
- `thesis/` — LaTeX manuscript workspace (`thesis/<project>/main.tex`).
- `.agents/` — vault-local skills (`skills/<id>/SKILL.md`).

## Paper questions

Answer explanations, comparisons and result checks in chat. Write lecture notes only for an explicit save request or the paper-reader workflow. Protect user notes and use them only as background.

- Desktop evidence turns follow the supplied scope, executable and binding. Use sufficient selections immediately. With expansion unavailable, state any gaps. Never bypass limits by switching tools, downloading or reading files directly.
- When independently authorized, start from the known folder. Prefer TeX, then PAPER.md, then the local PDF. Avoid catalog scans and automatic parsing.
- Append these arguments to the current executable. P means a known paper path and C means the complete unchanged agentero://cite/ URI.

```text
read "$P" --json
read "$P" --section "Method" --max-chars 1800 --json
read "$P" --page 3 --json
search "keyword" --in "$P" --kind body --limit 3 --json
read "$C" --json
help read --json
```

Use agentero-cli for advanced retrieval or authorized management, paper-reader for saved lecture notes and agentero-experiments for authorized machine or run operations. If a skill is missing, use command-specific help within the granted scope.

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
