---
name: agentero-cli
version: 34
description: 在 Agentero 按章节、页码、原句或引用核验研究证据，处理 CLI 报错，或管理论文、标注与笔记。
---

# Agentero CLI

## Paper evidence

Attachments provide context. Follow the user's source requirements and the agent's own permissions. Read local Markdown and TeX directly with native tools. Use the CLI for catalog queries, online literature search, PDF pages and regions, versioned citations and authorized writes.

In desktop chat, always use the supplied command prefix, including `--hosted`. The host selects the Vault and handles approvals. Never copy credentials or override the Vault. If the binding is unavailable, report the gap and stop using the CLI.

Start with `-h`, then `paper -h` or `paper regions -h`. Use `--help` for options and JSON fields. Append these examples to the supplied prefix, replacing `<paper>` with the paper folder.

```text
read "<paper>"
read "<paper>" --section "Method" --section "Experiments" --max-chars 6000
read "<paper>" --page 2-3,8
search "robustness" --in "<paper>/attachments/Online Appendix.pdf"
read "<paper>/attachments/Online Appendix.pdf" --page 1-3
paper regions "<paper>" --kind figure
paper relations "<paper>" --direction cited-by
paper get "<paper>" --json --fields path,state,revision,layout
```

- Use the default text for reading. Inspect available assets and sections before claiming full coverage (`paper get` and `read "<paper>"` list attachment PDFs when present; standalone PDFs are searched with `--in "<file>.pdf"` and read by `--page`). A heading page locates the heading only. For structured results use `--json --fields text,truncated,next_cursor` on reads or `--json --fields region,page,title,image` on regions.
- For precise local matches use `search "batch size" --in "<paper>" --kind body --limit 5`. Verify a returned reference with `read hit:1` in the same turn. For durable citations request JSON and keep the full `agentero://cite/` URI. For an expired reference repeat the lookup. For pagination, keep the original options and replace or add `--cursor`. Use `paper search "<title or topic>"` for online literature discovery (no vault required; supports `--scope all|openalex|scholarly|open-access|preprint|biomedical`, `--year 2024-2026`, `--sort relevance|citations|date`, `--open-access`, `--min-citations`, `--venue`, `--author`, and `--plain` for piping into `paper import id`; `paper discover` was removed). `paper import id` also accepts OpenAlex Work IDs/URLs (`https://openalex.org/W...`), and `paper download` automatically cascades across OpenAlex multi-location OA PDFs, Unpaywall, PMC S3, Semantic Scholar, Crossref, and configured school WebVPN / EZProxy / Subdomain / CARSI gateways (from desktop `settings.json` or `AGENTERO_INSTITUTION_PROXY_*` env vars).
- Check `paper get` `layout.status` (`no_pdf`, `missing`, `queued`, `running`, `ready`, `warning`, `incomplete`, `failed`) before assuming layout regions exist. To build or refresh body Markdown and layout data, use `paper analyze "<paper>"` (`--target all|body|layout`, optional `--provider paddle|mineru|llamaparse`, `--page 1-3`, `--refresh`); it follows desktop `settings.json`, delegating default `local` ONNX layout to a running desktop app with the vault open (returning `partial: true` on `--target all` if desktop layout is unavailable, and `revision_conflict` if `--refresh` hits untracked edits in `PAPER.md`).
- Use the image path from `paper regions` directly. Layout analysis is required and missing PNGs may be generated. For a full caption request `--json --fields region,page,caption,image`. If a new crop is needed, run `paper render "<paper>" --region figure-1 --output notes/assets/figure-1.png` with the actual region ID and a new destination. Without a layout use `--page 3 --box 0.08,0.12,0.84,0.36` in place of `--region`. Avoid inline Base64 in chat.
- Link images relative to the Markdown file. For cross-paper notes copy selected images into the note's assets folder and keep the paper, figure number and page. For LaTeX keep original vectors from `source/`.

In desktop chat, append `app present outputs/comparison.md` to the supplied prefix to publish an existing file to this turn.

## Independent use

Standalone commands resolve the Vault from `--vault`, `AGENTERO_VAULT` or the current directory. Optional PATH installs expose `~/.local/bin/agentero` on POSIX and `agentero-cli.cmd` on Windows. Set `AGENTERO_OUTPUT=json` or pass `--json` for structured output. Only perform management when explicitly authorized and available.

Before writing Markdown notes, follow [the Vault note syntax reference](note-syntax.md).

## Standalone write examples

```sh
agentero paper import id 1706.03762 --json
agentero paper analyze papers/atlas --target layout --json
agentero paper copy papers/atlas --into papers/reading --link --json
agentero paper get papers/atlas --json --fields path,state,revision,layout
agentero read papers/atlas --part notes --json --fields source,revision
agentero paper note append papers/atlas --content "- Key takeaway" --request-id note-atlas-1 --json
agentero file remove drafts/obsolete.md --dry-run --json
```

Write commands accept either `--input FILE` (`-` for stdin) or inline `--content TEXT` / `--json-input JSON`. Use `--dry-run` to preview destructive changes before applying. For `paper update` previews include `preview` when selecting fields. For a replacement, pass `--if-revision` from the prior read. Keep the same `--request-id` when retrying an append after a lost response. Result JSON goes to stdout, diagnostics to stderr. Check the exit status before using a result.

External MCP clients can discover their available operations via `tools/list` (including `paper_analyze` when writes are allowed, and vault-free `paper_search` when online access is allowed); the local CLI works independently. `paper copy --link` replaces the removed `paper link` command; cross-vault copies use `--to-vault` without `--link`.
