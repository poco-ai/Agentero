---
name: agentero-cli
version: 25
description: 在 Agentero 按章节、页码、原句或引用核验研究证据，处理 CLI 报错，或管理论文、标注、笔记与表格。桌面已提供的首条读取命令可直接执行。
---

# Agentero CLI

## Paper evidence

Follow the current turn's capabilities. Keep its exact executable and environment, including in isolated shells. Never add `--vault` to a bound call. If expansion is unavailable, answer from supplied evidence and name the gaps. If the selection suffices, answer immediately.

Append the following arguments to that executable. Replace P with the authorized paper folder and C with an unchanged citation including `agentero://cite/`.

```text
read P --json
read P --section "Method" --max-chars 1800 --json
search "batch size" --in P --kind body --limit 3 --json
read C --json
read P --page 2-3,8 --json
paper relations P --direction cited-by --json
```

- Use returned coverage and outline when present. Abstract-only evidence supports a limited summary. Use an exact title or choose a candidate. A section start locates the heading only.
- When supported and granted, use `paper regions P --kind table --page 8 --json` or `--kind paragraph`, then verify the region's cite. Without verified layout, use a real passage and skip speculative PDF links.
- For stale citations, repeat the original search. Use the same arguments and returned cursor to continue. Stop at zero remaining or `budget_exhausted`. On scope errors stay within the original binding. Use `help read --json` for exact arguments.
- Use local `search` for evidence. `paper search` goes online. A question about experiment results only needs evidence. For authorized machine and run operations load agentero-experiments, or check leaf help if unavailable.

## Independent use

Standalone commands resolve the Vault from `--vault`, `AGENTERO_VAULT` or the current directory. Optional PATH installs expose `~/.local/bin/agentero` on POSIX and `agentero-cli.cmd` on Windows. Substitute the installed name below. Only perform management when explicitly authorized and available.

Before writing Markdown notes, follow [the Vault note syntax reference](note-syntax.md).

## Change an object

```sh
agentero paper import id 1706.03762 --json
agentero paper get papers/atlas --json
agentero read papers/atlas --part notes --json
agentero paper note append papers/atlas --input ./notes.md --request-id note-atlas-1 --json
agentero file remove drafts/obsolete.md --dry-run --json
```

For a replacement, pass the revision of the object being changed. Keep the same request ID when retrying the same append or row change after a lost response. Table revisions come from `table query`. Result JSON goes to stdout, diagnostics to stderr. Check the exit status before using a result.

Inside the desktop chat, `agentero app present outputs/comparison.md` publishes an existing file to the current turn. External MCP clients can discover their available operations via `tools/list`; the local CLI works independently.
