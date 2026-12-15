# Skills

Create Vault seeds these when missing. Pick with `$` in Composer.

| Skill | Role |
| --- | --- |
| `paper-reader` | 精读 → `{paper}/NOTES.md`，只创建可解析双链 |
| `paper-html-explainer` | 论文交互式单文件 HTML 讲解 → `{paper}/explainer.html`，含 7 组离线组件参考 |
| `agentero-cli` | headless `agentero` CLI，含只读双链检查；跨平台入口 |
| `agentero-experiments` | 本地与 SSH 机器、训练运行和指标管理 |
| `openui-blocks` | 论文阅读/科研只读 UI 块；由 `scripts/generate-openui-catalog.mjs` 生成 |
| `vault-normalizer` | 整理现有研究目录并对比迁移前后的双链诊断 |
| `idea-evaluator` | 研究 idea 评审 |
| `deep-research` | 综述级文献调研 |
| `research-paper-writing` | 论文写作与审稿前自查 |

## Versioning & upgrades

First-party (and vendored) bundled skills carry an integer frontmatter field:

```yaml
version: 1
```

Agentero compares complete packages, including references and scripts. Existing edits and removed packages are preserved. A lower version alone never permits replacement. Review updates in Agent settings. Keep the version when customizing to help identify the original release.

## Third-party source & license

`idea-evaluator` / `deep-research` are vendored from
[HKUSTDial/Supervisor-Skills](https://github.com/HKUSTDial/Supervisor-Skills)
(Yuyu Luo et al.).

**License: [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)**  
Full text lives in each vendored skill package's `LICENSE` file.

`paper-reader` / `paper-html-explainer` / `agentero-cli` / `agentero-experiments` / `vault-normalizer` are first-party (Agentero license).
