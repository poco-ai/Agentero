---
name: bump
description: >-
  Upgrade Agentero application, desktop, CLI, and release versions together.
  For a stable release, update the bundled bilingual changelog in the same bump.
  Use when changing the project version or preparing a release.
---

# Version Bump

Bump the Agentero application version and keep the desktop installers, CLI, and
release tag in lockstep. A stable release also updates the bundled bilingual
changelog.

## Usage

Provide a target version, such as `0.1.3` or `0.1.3-beta.1`. A stable release
also needs the planned release date (`YYYY-MM-DD`).

## Rules

1. Read the working tree and every version source first. Never discard or
   overwrite unrelated user changes.
2. Validate that the target version is valid SemVer; stop and ask for an explicit
   version when it is missing or ambiguous.
3. Update these fields together:
   - `version` in `package.json`.
   - `version` in `src-tauri/tauri.conf.json`.
   - package `version` in `src-tauri/Cargo.toml`.
   - package `version` in `crates/agentero-core/Cargo.toml` (`agentero_core::http`
     builds its User-Agent from `CARGO_PKG_VERSION`, so it must stay in lockstep
     with the main crate).
   - package `version` in `cli/Cargo.toml`.
   - package `version` in `crates/agentero-agent/Cargo.toml` (the installer
     matches the CLI version against this crate's `CARGO_PKG_VERSION`).
   - package `version` in `crates/agentero-harness/Cargo.toml`.
   - package `version` in `crates/agentero-remote/Cargo.toml`.
   - package `version` in `crates/agentero-mcp/Cargo.toml` (the MCP
     `Implementation` reports the service version from `CARGO_PKG_VERSION`, so it
     must stay in lockstep with the main crate).
   - `CFBundleShortVersionString` and `CFBundleVersion` in
     `src-tauri/ios-project.yml`.

   Android needs no manual edit: `tauri android build` regenerates `versionName`
   and `versionCode` in the gitignored
   `src-tauri/gen/android/app/tauri.properties` from `version` in
   `tauri.conf.json`.
4. For a stable release, prepend this version's entry to `releases` in
   `src/lib/update/changelog.json` and keep the history. Pre-releases leave this
   stable history untouched.
   - Set `tag` to `v<version>` and `releaseDate` to the confirmed planned date
     (`YYYY-MM-DD`). Confirm the date when it is missing; never substitute the
     tag time.
   - Verify the actual changes since the previous stable release. Write
     `summary.zh-CN` and `summary.en` as described in
     [Changelog entry](#changelog-entry).
   - Run `node scripts/validate-release-changelog.mjs "v<version>"`. Release CI
     validates this same file and uploads it from the tag; the installers embed
     it too.
5. After a Cargo manifest change, run the needed Cargo metadata/check commands
   and confirm `Cargo.lock` kept no stale local package version.
6. Check that every version field equals the target and that `agentero --version`
   still comes from the CLI package version.
7. Review the release constraints in `AGENTS.md`. Run
   `cargo metadata --no-deps --format-version 1` plus the frontend type check or
   build check appropriate to the environment.
8. Report the changed files, verification results, and next step. Unless the
   user asks, do not create a commit, tag, Release, or push.

## Changelog entry

`src/lib/update/changelog.json` is the in-app update history, not a copy of the
GitHub Release body. The Release body carries the detail, evidence links, and
contributor credit; the changelog shows the highlights ordinary users need
before updating.

- At most four bullets per group unless the user explicitly asks for more.
  Merge related changes into one bullet; one bullet may summarize several
  Release-body bullets.
- Order groups `新功能`, then `改进`, then `修复`, by user impact. Drop minor
  polish instead of spending a slot on it.
- Write one short sentence per bullet, phrased as what the user can now do.
  Omit internal names (modules, IPC, Dockview, mailbox, file names, CLI
  subcommands), implementation steps, test counts, and CI status.
- Keep the keyword rule (`**<keyword>**: ` with the colon outside the bold
  markers) and the `### ` group headings. Chinese comes first, English second,
  with the same bullet count, order, and meaning.
- Preserve compatibility changes and migration requirements.
- Example:
  `- **Agent 对话导航**: Agent 窗口列出对话目录，支持悬停预览和点击跳转。`

Approved and rejected examples: `references/changelog-good.md` and
`references/changelog-verbose.md`.

## Before tagging

The bump must land as its own commit, with the stable changelog entry in that
same commit, before the `v<version>` tag is created. With the `v` removed, the
tag must match every version field above.
