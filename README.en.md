<p align="center">
  <img src=".github/readme/hero.webp" alt="Agentero — An all-in-one research workspace for humans and AI agents" width="100%" />
</p>

<p align="center">
  Read papers, compare evidence, run experiments, and write with your favorite agent. Keep your research files on your own machine.
</p>

<p align="center">
  <a href="https://github.com/poco-ai/agentero/releases"><b>Download</b></a> ·
  <a href="https://agentero.app/">Website</a> ·
  <a href="https://docs.agentero.app/">Docs</a> ·
  <a href="README.md">中文</a>
</p>

<p align="center">
  <a href="https://github.com/poco-ai/agentero/releases"><img alt="Release" src="https://img.shields.io/github/v/release/poco-ai/agentero?include_prereleases&color=3867ce"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/github/license/poco-ai/agentero"></a>
  <a href="https://github.com/poco-ai/agentero/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/poco-ai/agentero?style=flat&color=e3b341"></a>
</p>

## From a question to a paper

**For the same image, why might a ViT encoder see 196 patches while an MAE encoder sees only 49 during pretraining?**

### Find papers and compare them with your agent

Discover papers through daily arXiv recommendations, RSS feeds, and citation graphs, or import your Zotero library. Mention [ViT](https://arxiv.org/abs/2010.11929) and [MAE](https://arxiv.org/abs/2111.06377) with `@` in the same prompt. Ask your agent to compare Figure 1 in each paper and identify where mask tokens enter the model.

![The paper library, the MAE paper, and an agent prompt referencing ViT and MAE](.github/readme/workspace.webp)

### Read and annotate the original

Select a passage to translate it, highlight the evidence, and leave a comment in the margin. Here, MAE masks 75% of the patches and sends only the visible 49 to the encoder.

![A translated passage, a yellow highlight, and a margin note on page 2 of the MAE paper](.github/readme/reading.webp)

![check the connection map of the paper](.github/readme/connectionmap.webp)

<details>
<summary>See the PDF alongside Markdown notes</summary>

Embed figures and annotations in your notes. Click an annotation to return to the original passage.

![A paper alongside notes comparing the two encoders](.github/readme/notes.webp)

</details>

### Compare experimental results

Run experiments locally or over SSH, inspect logs and metrics, and compare runs in a results table.

The dashboard below tracks nine CPU runs. Reducing the patch count from 196 to 49 cut the time for the attention score matrix product from 6.12 to 1.40 µs in this test.

![Local CPU measurements across different sequence lengths](.github/readme/experiment.webp)

### Write up the results

Start with a conference template, cite papers from your library, and preview the compiled PDF beside your LaTeX source. Discuss review comments with your agent and connect GitHub to compare or restore drafts.

![LaTeX source and compiled manuscript side by side](.github/readme/writing.webp)

## Bring your own tools

- **Agents and automation** — Connect Claude Code, Codex, or OpenCode via [ACP](https://docs.agentero.app/usage/agents/). Reuse workflows with Skills, connect external clients through [MCP](https://docs.agentero.app/usage/advanced/mcp/), and batch-process papers with the [CLI](https://docs.agentero.app/usage/advanced/cli/).
- **Local files and sync** — Open PDF, Markdown, and LaTeX files directly. Paper metadata lives in `.agentero/catalog.sqlite`. Export BibTeX or BibLaTeX, sync through your account, object storage, WebDAV or Git with one-way mirror backups, or open a remote vault over SSH.

External agents and online services process the materials you share according to your configuration.

## Get started

[Download for macOS, Windows, or Linux](https://github.com/poco-ai/agentero/releases) · [Installation](https://docs.agentero.app/usage/getting-started/install/) · [Your first paper](https://docs.agentero.app/usage/getting-started/first-paper/) · [Contribute](CONTRIBUTING.md)

<details>
<summary>Homebrew and other integrations</summary>

```bash
brew tap poco-ai/agentero
brew install --cask agentero  # macOS
brew install agentero         # optional CLI
```

- **DeepSeek Harness (dsh) plugin**: use the Agentero library, notes, and PDF reader directly inside [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Install with `dsh plugin --profile web add @poco-ai/agentero-dsh`; see [agentero-dsh-plugin](https://github.com/poco-ai/agentero-dsh-plugin).

</details>

<details>
<summary>Linux troubleshooting</summary>

If the window stays blank, or scrolling and typing feel laggy, WebKitGTK may be running without hardware acceleration. Check whether these variables are set:

```bash
grep -rn "WEBKIT_\|GDK_BACKEND" ~/.zshrc ~/.bashrc ~/.profile /etc/environment 2>/dev/null
grep -rn "WEBKIT_" ~/.local/share/applications/ 2>/dev/null
```

If so, replace `WEBKIT_DISABLE_DMABUF_RENDERER=1` with the following, which keeps hardware compositing and only bypasses the failing buffer path:

```bash
export WEBKIT_DMABUF_RENDERER_FORCE_SHM=1
```

When launching from a desktop icon, `.zshrc` has no effect; update the launcher as well:

```ini
Exec=env WEBKIT_DMABUF_RENDERER_FORCE_SHM=1 /usr/bin/agentero %U
```

> On WebKitGTK 2.52+ these variables disable hardware compositing and threaded scrolling together, forcing full-window CPU repaints and sustained high CPU usage.

</details>

## Acknowledgements & Community

* Thanks to the [LinuxDo](https://linux.do/) and [ModelScope](https://modelscope.cn/) communities for their suggestions and feedback during early testing.
* Thanks to [AtomGit](https://gitcode.com/poco-ai/Agentero) for hosting the domestic mirror.

<details>
<summary>Join the WeChat group</summary>

<p align="center">
  <img src="docs/public/assets/community-qr.png" alt="Agentero WeChat group QR code" width="240" />
  <br/>
  <sub>Scan to join the WeChat user group (Chinese-speaking) for tips, feedback, and release news. The QR code is valid for 7 days; if it has expired, leave a note in the <a href="https://github.com/poco-ai/Agentero/issues">Issues</a>.</sub>
</p>
</details>

If Agentero helps your daily research, please consider giving the project a **⭐ Star** on GitHub.

Thanks to all contributors!

![contributors img Made with contrib.rocks](https://contrib.rocks/image?repo=poco-ai/Agentero)

<details>
<summary>Star History</summary>

[![Star History Chart](https://api.star-history.com/chart?repos=poco-ai/agentero&type=date&legend=top-left&sealed_token=dKsoXrNYkG3u-nEL3OLp0_aTrlN-GjDpvVEVJvC3xjH13q3viEwwkkB5m6LYT3iKu6LZXtZpQAXalvBwaFQdYgVTjTA1Dzp6NGe_BUQXA1cMt57wNdrYvA)](https://www.star-history.com/?type=date&repos=poco-ai%2Fagentero)

</details>

## License

This project is licensed under the [MIT License](LICENSE).
