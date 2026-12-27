---
name: agentero-cli
version: 31
description: 在 Agentero 按章节、页码、原句或引用核验研究证据，处理 CLI 报错，或管理论文、标注与笔记。
---

# Agentero CLI

## Paper evidence

Attachments provide context. Follow the user's source requirements and the agent's own permissions. Read local Markdown and TeX directly with native tools. Use the CLI for catalog queries, online literature search, PDF pages and regions, versioned citations and authorized writes.

In desktop chat, always use the supplied command prefix, including `--hosted`. The host selects the Vault and JSON output. Never copy credentials or override the Vault. If the binding is unavailable, report the gap and stop using the CLI.

Append these arguments to the CLI prefix. Replace `<paper>` with the paper folder and `<cite_or_ref>` with a same-turn `read_ref` (e.g. `hit:1`) or an unchanged `agentero://cite/` URI.

```text
read "<paper>" --json
read "<paper>" --section "Method" --section "Experiments" --max-chars 6000 --json
search "batch size" --in "<paper>" --kind body --limit 5 --json
read "<cite_or_ref>" --json
read "<paper>" --page 2-3,8 --json
paper relations "<paper>" --direction cited-by --json
```

- Use returned `coverage` (including `notes`, `page_count`) and `outline`. Abstract-only evidence supports a limited summary. `--section` accepts exact titles, unique prefixes, and multiple repeated flags in one call. A `section_start` locates the heading only.
- Use `paper regions "<paper>" --kind figure|table|algorithm|formula|paragraph --page 8 --json`, then verify the region's `read_ref` or `cite`. For figures, tables, algorithms, and numbered formulas, `paper regions` automatically backfills missing PNG crops under `{paper}/images/{figures,tables,algorithms,formulas}/<id>.png` and returns the Vault-relative `image` path plus full `caption`.
- When embedding paper visuals in Markdown notes, prefer the verified `image` path returned by `paper regions` (already PNG with merged subpanels and captions), then raster/SVG files in `source/figures/` if layout analysis has not been run, and finally fall back to `paper render "<paper>" --page <n> [--box x,y,w,h] [--padding 0.01] --output <path>` (or `--region <id>` for a fresh crop). For cross-paper notes (e.g. `notes/survey.md`), copy selected images into `{mdDir}/assets/` and link relatively (`./assets/...`), keeping source paper, figure/table number, and page provenance. For LaTeX manuscripts (`thesis/`), keep original vector files from `source/`.
- For stale citations, repeat the original search. Use the same arguments and returned cursor to continue. Use `help <cmd> --json` for compact leaf/group discovery (`--full` for the full tree) and `--fields a,b,c` to trim large lists.
- Use local `search` for evidence. `paper search` goes online.

In desktop chat, append `app present outputs/comparison.md` to the supplied prefix to publish an existing file to this turn.

## Independent use

Standalone commands resolve the Vault from `--vault`, `AGENTERO_VAULT` or the current directory. Optional PATH installs expose `~/.local/bin/agentero` on POSIX and `agentero-cli.cmd` on Windows. Set `AGENTERO_OUTPUT=json` or pass `--json` for structured output. Only perform management when explicitly authorized and available.

Before writing Markdown notes, follow [the Vault note syntax reference](note-syntax.md).

## Standalone write examples

```sh
agentero paper import id 1706.03762 --json
agentero paper get papers/atlas --json
agentero read papers/atlas --part notes --json
agentero paper note append papers/atlas --content "- Key takeaway" --request-id note-atlas-1 --json
agentero file remove drafts/obsolete.md --dry-run --json
```

Write commands accept either `--input FILE` (`-` for stdin) or inline `--content TEXT` / `--json-input JSON`. Use `--dry-run` to preview destructive changes before applying. For a replacement, pass `--if-revision` from the prior read. Keep the same `--request-id` when retrying an append after a lost response. Result JSON goes to stdout, diagnostics to stderr. Check the exit status before using a result.

External MCP clients can discover their available operations via `tools/list`; the local CLI works independently.
