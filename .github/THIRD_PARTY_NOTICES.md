# 第三方开源组件与许可证披露

> 适用版本：Agentero 0.11.9 及之后版本。基线更新日期为 2026-12-12。
> 本文件面向使用者与分发者，说明 Agentero 随发行物提供的第三方开源组件、版本与许可证。完整传递依赖以 `pnpm-lock.yaml`、`Cargo.lock` 和 `src-tauri/adapters/manifest.json` 为准。

## 1. 披露范围

本披露覆盖 Agentero 桌面应用（macOS / Windows / Linux）、`agentero` CLI、移动端共享的前端资源，以及安装包内随附的第三方二进制、模型与字体。

不包含：

- 开发、测试与构建工具链（如 Vite、Biome、Clippy）；
- 用户自行安装的 Agent CLI（Claude Code、Codex 等）及其依赖；
- 用户在设置中自行配置的第三方 API 服务；
- 用户 Vault 中的论文、笔记与其他个人数据。

## 2. 随发行物分发的第三方组件

| 组件 | 版本 | 许可证 | 用途 | 上游 |
| --- | --- | --- | --- | --- |
| PDFium（桌面动态库） | chromium/8193 | BSD-3-Clause | PDF 渲染与文本提取 | https://pdfium.googlesource.com/pdfium/ |
| Tesseract OCR | 5.5.5（经 `tesseract-rs` 0.5.2 静态构建） | Apache-2.0 | 扫描版 PDF 的 OCR 回退 | https://github.com/tesseract-ocr/tesseract |
| Leptonica | 1.87.0 | BSD-2-Clause | Tesseract 图像处理依赖 | http://www.leptonica.org/ |
| tessdata_best（eng / tur） | 构建时快照 | Apache-2.0 | Tesseract 语言数据 | https://github.com/tesseract-ocr/tessdata_best |
| ONNX Runtime Web | 1.31.1 | MIT | 浏览器内版面模型推理 | https://github.com/microsoft/onnxruntime |
| PP-DocLayoutV3 ONNX | fp16 转换版 | Apache-2.0 | PDF 版面检测模型 | https://github.com/PaddlePaddle/PaddleOCR |
| EmbedPDF 运行时与 PDFium WASM | 2.15.1 | MIT（PDFium 部分为 BSD-3-Clause） | PDF 查看器运行时 | https://www.embedpdf.com/ |
| EmbedPDF v3 | 3.6.0 | Apache-2.0 | 普通 PDF 阅读 | https://github.com/embedpdf/embed-pdf-viewer |
| EmbedPDF 多语言字体 | 1.0.0 | OFL-1.1 | PDF 中日韩等字体回退 | https://www.embedpdf.com/ |
| Geist Variable | 5.3.1 | OFL-1.1 | 界面字体 | https://fontsource.org/fonts/geist |
| Claude Agent ACP Adapter | 0.117.1 | Apache-2.0 | 内置 ACP Adapter 离线回退 | https://github.com/agentclientprotocol/claude-agent-acp |
| Codex ACP Adapter | 2.14.1 | Apache-2.0 | 内置 ACP Adapter 离线回退 | https://github.com/agentclientprotocol/codex-acp |
| realtime-tex（rtex-core / rtex-dl / TeX 支持文件） | 0.0.11 | MIT | LuaLaTeX 实时段落预览 | https://github.com/HenryXiaoYang/realtime-tex |
| realtime-tex VS Code 预览渲染器（移植） | 0.0.5 | MIT | display list → Canvas 渲染 | https://github.com/HenryXiaoYang/realtime-tex-vsc-plugin |

> 内置的两个 ACP Adapter 是独立的 npm 依赖树，其传递依赖以 MIT / ISC / BSD / Apache-2.0 为主。完整清单见 `scripts/acp-adapters/package-lock.json` 固定的版本与 `src-tauri/adapters/manifest.json`。

## 3. 前端直接依赖

以下为 `package.json` 中的生产依赖（其中 `tailwindcss` / `@tailwindcss/vite` 仅在构建期使用）。版本以本次基线解析结果为准；升级依赖后请同步更新本表。

| 包 | 版本 | 许可证 | 上游 |
| --- | --- | --- | --- |
| `@base-ui/react` | 1.9.0 | MIT | https://www.npmjs.com/package/@base-ui/react |
| `@better-auth-ui/core` | 1.7.35 | MIT | https://www.npmjs.com/package/@better-auth-ui/core |
| `@codemirror/autocomplete` | 6.20.4 | MIT | https://code.haverbeke.berlin/codemirror/autocomplete |
| `@codemirror/commands` | 6.11.2 | MIT | https://www.npmjs.com/package/@codemirror/commands |
| `@codemirror/lang-css` | 6.3.1 | MIT | https://www.npmjs.com/package/@codemirror/lang-css |
| `@codemirror/lang-html` | 6.4.12 | MIT | https://www.npmjs.com/package/@codemirror/lang-html |
| `@codemirror/lang-javascript` | 6.2.5 | MIT | https://www.npmjs.com/package/@codemirror/lang-javascript |
| `@codemirror/lang-json` | 6.0.2 | MIT | https://github.com/codemirror/lang-json |
| `@codemirror/lang-markdown` | 6.5.3 | MIT | https://www.npmjs.com/package/@codemirror/lang-markdown |
| `@codemirror/lang-python` | 6.2.1 | MIT | https://github.com/codemirror/lang-python |
| `@codemirror/lang-yaml` | 6.1.3 | MIT | https://www.npmjs.com/package/@codemirror/lang-yaml |
| `@codemirror/language` | 6.13.1 | MIT | https://code.haverbeke.berlin/codemirror/language |
| `@codemirror/legacy-modes` | 6.5.5 | MIT | https://code.haverbeke.berlin/codemirror/legacy-modes |
| `@codemirror/lint` | 6.9.8 | MIT | https://code.haverbeke.berlin/codemirror/lint |
| `@codemirror/search` | 6.7.3 | MIT | https://www.npmjs.com/package/@codemirror/search |
| `@codemirror/state` | 6.7.6 | MIT | https://code.haverbeke.berlin/codemirror/state |
| `@codemirror/view` | 6.44.3 | MIT | https://code.haverbeke.berlin/codemirror/view |
| `@embedpdf/ai` | 0.0.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/core` | 2.15.1 | MIT | https://www.npmjs.com/package/@embedpdf/core |
| `@embedpdf/engine` | 3.6.0 | Apache-2.0 | https://www.npmjs.com/package/@embedpdf/engine |
| `@embedpdf/engines` | 2.15.1 | MIT | https://www.embedpdf.com/docs/engines/introduction |
| `@embedpdf/models` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/pdfium` | 2.15.1 | MIT | https://www.embedpdf.com/docs/pdfium/introduction |
| `@embedpdf/plugin-ai-manager` | 0.0.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-annotation` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-bookmark` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-document-manager` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-history` | 2.15.1 | MIT | https://www.npmjs.com/package/@embedpdf/plugin-history |
| `@embedpdf/plugin-interaction-manager` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-layout-analysis` | 0.0.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-render` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-scroll` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-search` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-selection` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-spread` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-tiling` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-viewport` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/plugin-zoom` | 2.15.1 | MIT | https://www.embedpdf.com/docs |
| `@embedpdf/react` | 3.6.0 | Apache-2.0 | https://www.npmjs.com/package/@embedpdf/react |
| `@flowershow/remark-wiki-link` | 3.4.0 | MIT | https://github.com/flowershow/remark-wiki-link#readme |
| `@fontsource-variable/geist` | 5.3.1 | OFL-1.1 | https://fontsource.org/fonts/geist |
| `@glideapps/glide-data-grid` | 6.0.4-alpha24 | MIT | https://www.npmjs.com/package/@glideapps/glide-data-grid |
| `@hocuspocus/provider` | 4.10.0 | MIT | https://www.npmjs.com/package/@hocuspocus/provider |
| `@lezer/highlight` | 1.2.5 | MIT | https://github.com/lezer-parser/highlight |
| `@lezer/markdown` | 1.8.3 | MIT | https://www.npmjs.com/package/@lezer/markdown |
| `@openuidev/lang-core` | 1.3.0 | MIT | https://www.npmjs.com/package/@openuidev/lang-core |
| `@pdf-lib/fontkit` | 1.1.1 | MIT | https://github.com/Hopding/fontkit |
| `@platejs/basic-nodes` | 53.0.0 | MIT | https://platejs.org |
| `@platejs/code-block` | 53.0.0 | MIT | https://platejs.org |
| `@platejs/dnd` | 53.3.8 | MIT | https://platejs.org |
| `@platejs/find-replace` | 53.0.0 | MIT | https://platejs.org |
| `@platejs/footnote` | 53.0.0 | MIT | https://platejs.org |
| `@platejs/indent` | 53.0.0 | MIT | https://platejs.org |
| `@platejs/link` | 53.3.5 | MIT | https://www.npmjs.com/package/@platejs/link |
| `@platejs/list` | 53.3.13 | MIT | https://platejs.org |
| `@platejs/markdown` | 53.5.3 | MIT | https://platejs.org |
| `@platejs/math` | 53.3.12 | MIT | https://platejs.org |
| `@platejs/media` | 53.1.4 | MIT | https://platejs.org |
| `@platejs/mention` | 53.0.0 | MIT | https://platejs.org |
| `@platejs/selection` | 53.5.8 | MIT | https://platejs.org |
| `@platejs/table` | 53.0.9 | MIT | https://platejs.org |
| `@platejs/toc` | 53.0.0 | MIT | https://platejs.org |
| `@radix-ui/react-toolbar` | 1.2.4 | MIT | https://radix-ui.com/primitives |
| `@radix-ui/react-use-controllable-state` | 1.3.3 | MIT | https://radix-ui.com/primitives |
| `@shadcn/react` | 0.3.1 | MIT | https://www.npmjs.com/package/@shadcn/react |
| `@stepperize/react` | 9.2.0 | MIT | https://stepperize.vercel.app |
| `@streamdown/cjk` | 1.0.6 | Apache-2.0 | https://github.com/vercel/streamdown |
| `@streamdown/math` | 1.1.0 | Apache-2.0 | https://github.com/vercel/streamdown |
| `@streamdown/mermaid` | 1.0.5 | Apache-2.0 | https://github.com/vercel/streamdown |
| `@tailwindcss/vite` | 4.3.5 | MIT | https://tailwindcss.com |
| `@tanstack/query-core` | 5.108.7 | MIT | https://www.npmjs.com/package/@tanstack/query-core |
| `@tanstack/react-pacer` | 0.24.1 | MIT | https://www.npmjs.com/package/@tanstack/react-pacer |
| `@tanstack/react-query` | 5.108.7 | MIT | https://www.npmjs.com/package/@tanstack/react-query |
| `@tanstack/react-virtual` | 3.14.34 | MIT | https://tanstack.com/virtual |
| `@tauri-apps/api` | 2.13.0 | Apache-2.0 OR MIT | https://github.com/tauri-apps/tauri#readme |
| `@tauri-apps/plugin-deep-link` | 2.6.3 | MIT OR Apache-2.0 | https://github.com/tauri-apps/plugins-workspace |
| `@tauri-apps/plugin-dialog` | 2.9.0 | MIT OR Apache-2.0 | https://github.com/tauri-apps/plugins-workspace |
| `@tauri-apps/plugin-fs` | 2.8.0 | MIT OR Apache-2.0 | https://github.com/tauri-apps/plugins-workspace |
| `@tauri-apps/plugin-log` | 2.10.2 | MIT OR Apache-2.0 | https://github.com/tauri-apps/plugins-workspace |
| `@tauri-apps/plugin-notification` | 2.8.1 | MIT OR Apache-2.0 | https://www.npmjs.com/package/@tauri-apps/plugin-notification |
| `@tauri-apps/plugin-opener` | 2.7.3 | MIT OR Apache-2.0 | https://github.com/tauri-apps/plugins-workspace |
| `@tauri-apps/plugin-process` | 2.4.0 | MIT OR Apache-2.0 | https://github.com/tauri-apps/plugins-workspace |
| `@tauri-apps/plugin-updater` | 2.14.1 | MIT OR Apache-2.0 | https://github.com/tauri-apps/plugins-workspace |
| `@xterm/addon-fit` | 0.11.0 | MIT | https://www.npmjs.com/package/@xterm/addon-fit |
| `@xterm/addon-web-links` | 0.12.0 | MIT | https://www.npmjs.com/package/@xterm/addon-web-links |
| `@xterm/addon-webgl` | 0.19.0 | MIT | https://www.npmjs.com/package/@xterm/addon-webgl |
| `@xterm/xterm` | 6.0.0 | MIT | https://www.npmjs.com/package/@xterm/xterm |
| `@zxing/browser` | 0.2.1 | MIT | https://github.com/zxing-js/browser |
| `better-auth` | 1.7.30 | MIT | https://www.npmjs.com/package/better-auth |
| `class-variance-authority` | 0.7.1 | Apache-2.0 | https://github.com/joe-bell/cva#readme |
| `clsx` | 2.1.1 | MIT | https://www.npmjs.com/package/clsx |
| `cmdk` | 1.1.1 | MIT | https://github.com/pacocoursey/cmdk#readme |
| `cn` | 0.5.2 | MIT | https://www.npmjs.com/package/cn |
| `codemirror` | 6.0.2 | MIT | https://github.com/codemirror/basic-setup |
| `codemirror-lang-latex` | 0.6.2 | AGPL-3.0-or-later | https://texlyre.github.io/codemirror-lang-latex/ |
| `dockview` | 7.0.4 | MIT | https://github.com/mathuo/dockview |
| `dockview-react` | 7.0.4 | MIT | https://github.com/mathuo/dockview |
| `dompurify` | 3.5.1 | (MPL-2.0 OR Apache-2.0) | https://github.com/cure53/DOMPurify |
| `driver.js` | 1.14.0 | MIT | https://driverjs.com |
| `harfbuzzjs` | 1.6.4 | MIT | https://www.npmjs.com/package/harfbuzzjs |
| `html-react-parser` | 6.1.12 | MIT | https://www.npmjs.com/package/html-react-parser |
| `html-to-image` | 1.11.13 | MIT | https://github.com/bubkoo/html-to-image#readme |
| `i18next` | 27.2.12 | MIT | https://www.i18next.com |
| `katex` | 0.19.1 | MIT | https://katex.org |
| `lodash` | 4.18.1 | MIT | https://www.npmjs.com/package/lodash |
| `lowlight` | 3.3.0 | MIT | https://www.npmjs.com/package/lowlight |
| `lucide-react` | 1.91.0 | ISC | https://lucide.dev |
| `marked` | 16.4.2 | MIT | https://www.npmjs.com/package/marked |
| `mdast-util-math` | 3.0.0 | MIT | https://www.npmjs.com/package/mdast-util-math |
| `mdast-util-mdx-jsx` | 3.2.2 | MIT | https://www.npmjs.com/package/mdast-util-mdx-jsx |
| `motion` | 15.0.2 | MIT | https://github.com/motiondivision/motion |
| `nanoid` | 6.0.2 | MIT | https://www.npmjs.com/package/nanoid |
| `next-themes` | 0.4.6 | MIT | https://github.com/pacocoursey/next-themes |
| `onnxruntime-web` | 1.31.1 | MIT | https://github.com/Microsoft/onnxruntime |
| `parse5` | 8.1.1 | MIT | https://www.npmjs.com/package/parse5 |
| `pdf-lib` | 1.17.1 | MIT | https://pdf-lib.js.org |
| `platejs` | 53.5.8 | MIT | https://platejs.org |
| `qrcode` | 1.5.4 | MIT | http://github.com/soldair/node-qrcode |
| `radix-ui` | 1.8.4 | MIT | https://radix-ui.com/primitives |
| `react` | 19.3.1 | MIT | https://react.dev/ |
| `react-dnd` | 16.0.1 | MIT | https://github.com/react-dnd/react-dnd |
| `react-dnd-touch-backend` | 16.0.1 | MIT | https://github.com/react-dnd/react-dnd |
| `react-dom` | 19.3.1 | MIT | https://react.dev/ |
| `react-i18next` | 18.0.3 | MIT | https://github.com/i18next/react-i18next |
| `react-icons` | 5.7.0 | MIT | https://github.com/react-icons/react-icons#readme |
| `react-resizable-panels` | 4.27.3 | MIT | https://react-resizable-panels.vercel.app/ |
| `react-responsive-carousel` | 3.2.23 | MIT | https://www.npmjs.com/package/react-responsive-carousel |
| `remark-cjk-friendly` | 2.3.4 | MIT | https://www.npmjs.com/package/remark-cjk-friendly |
| `remark-directive` | 4.0.0 | MIT | https://www.npmjs.com/package/remark-directive |
| `remark-emoji` | 5.0.2 | MIT | https://github.com/rhysd/remark-emoji#readme |
| `remark-gfm` | 4.0.1 | MIT | https://www.npmjs.com/package/remark-gfm |
| `remark-math` | 6.0.0 | MIT | https://github.com/remarkjs/remark-math/tree/main/packages/remark-math |
| `shiki` | 4.6.1 | MIT | https://github.com/shikijs/shiki#readme |
| `sonner` | 2.0.8 | MIT | https://sonner.emilkowal.ski/ |
| `streamdown` | 2.8.2 | Apache-2.0 | https://streamdown.ai |
| `tailwind-merge` | 3.7.3 | MIT | https://github.com/dcastil/tailwind-merge |
| `tailwindcss` | 4.3.5 | MIT | https://tailwindcss.com |
| `tauri-plugin-better-auth` | 0.1.8 | MIT | https://www.npmjs.com/package/tauri-plugin-better-auth |
| `thinking-orbs` | 0.3.2 | MIT | https://orbs.jakubantalik.com |
| `tw-animate-css` | 1.4.0 | MIT | https://github.com/Wombosvideo/tw-animate-css#readme |
| `unified` | 11.0.5 | MIT | https://www.npmjs.com/package/unified |
| `vue` | 3.5.47 | MIT | https://vuejs.org/ |
| `y-codemirror.next` | 0.3.6 | MIT | https://www.npmjs.com/package/y-codemirror.next |
| `y-protocols` | 1.0.7 | MIT | https://www.npmjs.com/package/y-protocols |
| `yjs` | 13.6.33 | MIT | https://www.npmjs.com/package/yjs |
| `zod` | 4.6.7 | MIT | https://zod.dev |
| `zustand` | 5.1.0 | MIT | https://github.com/pmndrs/zustand |

## 4. Rust 直接依赖

以下为 `src-tauri`、`crates/agentero-core`、`crates/agentero-mcp` 与 `cli` 中参与运行时构建的直接依赖（不含 dev-dependencies 与构建脚本依赖）。版本以 `Cargo.lock` 为准。

| Crate | 版本 | 许可证 | 上游 |
| --- | --- | --- | --- |
| `aes` | 0.9.4 | MIT OR Apache-2.0 | https://github.com/RustCrypto/block-ciphers |
| `agent-client-protocol` | 5.9.0 | Apache-2.0 | https://github.com/agentclientprotocol/rust-sdk |
| `apple-native-keyring-store` | 1.0.2 | MIT OR Apache-2.0 | https://crates.io/crates/apple-native-keyring-store |
| `async-trait` | 0.1.92 | MIT OR Apache-2.0 | https://github.com/dtolnay/async-trait |
| `axum` | 0.8.9 | MIT | https://github.com/tokio-rs/axum |
| `base64` | 0.23.1 | MIT OR Apache-2.0 | https://github.com/marshallpierce/rust-base64 |
| `bitflags` | 2.13.2 | MIT OR Apache-2.0 | https://github.com/bitflags/bitflags |
| `block2` | 0.6.2 | MIT | https://crates.io/crates/block2 |
| `cairo-rs` | 0.22.11 | MIT | https://crates.io/crates/cairo-rs |
| `chrono` | 0.4.46 | MIT OR Apache-2.0 | https://github.com/chronotope/chrono |
| `clap` | 4.6.10 | MIT OR Apache-2.0 | https://github.com/clap-rs/clap |
| `crypto_box` | 0.9.1 | Apache-2.0 OR MIT | https://github.com/RustCrypto/nacl-compat/tree/master/crypto_box |
| `dirs` | 7.0.0 | MIT OR Apache-2.0 | https://github.com/soc/dirs-rs |
| `dom_query` | 0.30.0 | MIT | https://crates.io/crates/dom_query |
| `dom_smoothie` | 0.20.0 | MIT | https://github.com/niklak/dom_smoothie |
| `duckdb` | 1.20001.0 | MIT | https://crates.io/crates/duckdb |
| `dunce` | 1.0.5 | CC0-1.0 OR MIT-0 OR Apache-2.0 | https://crates.io/crates/dunce |
| `ed25519-dalek` | 3.0.0 | BSD-3-Clause | https://github.com/dalek-cryptography/curve25519-dalek/tree/main/ed25519-dalek |
| `encoding_rs` | 0.8.44 | (Apache-2.0 OR MIT) AND BSD-3-Clause | https://github.com/hsivonen/encoding_rs |
| `env_logger` | 0.11.13 | MIT OR Apache-2.0 | https://github.com/rust-cli/env_logger |
| `feed-rs` | 3.1.0 | MIT | https://github.com/feed-rs/feed-rs |
| `fern` | 0.7.1 | MIT | https://crates.io/crates/fern |
| `flate2` | 1.1.11 | MIT OR Apache-2.0 | https://github.com/rust-lang/flate2-rs |
| `fontdb` | 0.24.0 | MIT | https://github.com/RazrFalcon/fontdb |
| `futures-util` | 0.3.34 | MIT OR Apache-2.0 | https://github.com/rust-lang/futures-rs |
| `gtk` | 0.19.0 | MIT | https://crates.io/crates/gtk |
| `hayagriva` | 0.10.1 | MIT OR Apache-2.0 | https://crates.io/crates/hayagriva |
| `hex` | 0.4.3 | MIT OR Apache-2.0 | https://github.com/KokaKiwi/rust-hex |
| `htmd` | 0.7.0 | Apache-2.0 | https://github.com/letmutex/htmd |
| `inquire` | 0.9.5 | MIT | https://github.com/mikaelmello/inquire |
| `jsonschema` | 0.65.0 | MIT | https://crates.io/crates/jsonschema |
| `keyring` | 4.2.0 | MIT OR Apache-2.0 | https://crates.io/crates/keyring |
| `liteparse` | 2.23.3 | Apache-2.0 | https://github.com/run-llama/liteparse |
| `liteparse-pdfium` | 1.17.0 | Apache-2.0 | https://github.com/run-llama/liteparse |
| `log` | 0.4.35 | MIT OR Apache-2.0 | https://github.com/rust-lang/log |
| `notify-debouncer-full` | 0.8.0 | MIT OR Apache-2.0 | https://github.com/notify-rs/notify |
| `objc2` | 0.6.5 | MIT | https://crates.io/crates/objc2 |
| `objc2-app-kit` | 0.3.2 | Zlib OR Apache-2.0 OR MIT | https://crates.io/crates/objc2-app-kit |
| `objc2-foundation` | 0.3.2 | MIT | https://crates.io/crates/objc2-foundation |
| `objc2-web-kit` | 0.3.2 | Zlib OR Apache-2.0 OR MIT | https://crates.io/crates/objc2-web-kit |
| `openssh` | 0.11.6 | MIT OR Apache-2.0 | https://github.com/openssh-rust/openssh |
| `openssh-sftp-client` | 0.15.12 | MIT | https://github.com/openssh-rust/openssh-sftp-client |
| `os_info` | 3.15.0 | MIT | https://github.com/stanislav-tkach/os_info |
| `portable-pty` | 0.9.0 | MIT | https://crates.io/crates/portable-pty |
| `posthog` | 1.20.2 | MIT | https://github.com/posthog/posthog-rs |
| `pulldown-cmark` | 0.13.6 | MIT | https://github.com/raphlinus/pulldown-cmark |
| `regex` | 1.13.2 | MIT OR Apache-2.0 | https://crates.io/crates/regex |
| `reqwest` | 0.13.5 | MIT OR Apache-2.0 | https://github.com/seanmonstar/reqwest |
| `ring` | 0.17.14 | Apache-2.0 AND ISC | https://crates.io/crates/ring |
| `rmcp` | 3.13.0 | Apache-2.0 | https://github.com/modelcontextprotocol/rust-sdk/ |
| `roxmltree` | 0.21.3 | MIT OR Apache-2.0 | https://github.com/RazrFalcon/roxmltree |
| `rtex-core` | 0.0.11 | MIT | https://github.com/HenryXiaoYang/realtime-tex |
| `rusqlite` | 0.44.0 | MIT | https://github.com/rusqlite/rusqlite |
| `rustls` | 0.23.49 | Apache-2.0 OR ISC OR MIT | https://github.com/rustls/rustls |
| `schemars` | 1.2.3 | MIT | https://github.com/GREsau/schemars |
| `security-framework` | 3.7.0 | MIT OR Apache-2.0 | https://github.com/kornelski/rust-security-framework |
| `security-framework-sys` | 2.17.0 | MIT OR Apache-2.0 | https://github.com/kornelski/rust-security-framework |
| `semver` | 1.0.28 | MIT OR Apache-2.0 | https://crates.io/crates/semver |
| `serde` | 1.0.230 | MIT OR Apache-2.0 | https://github.com/serde-rs/serde |
| `serde_json` | 1.0.157 | MIT OR Apache-2.0 | https://github.com/serde-rs/json |
| `sha2` | 0.11.3 | MIT OR Apache-2.0 | https://github.com/RustCrypto/hashes |
| `soup3` | 0.9.0 | MIT | https://crates.io/crates/soup3 |
| `specta` | 2.0.0-rc.29 | MIT | https://github.com/specta-rs/specta |
| `specta-typescript` | 0.0.16 | MIT | https://github.com/specta-rs/specta |
| `subtle` | 2.6.1 | BSD-3-Clause | https://crates.io/crates/subtle |
| `tar` | 0.4.46 | MIT OR Apache-2.0 | https://github.com/composefs/tar-rs |
| `tauri` | 2.13.0 | Apache-2.0 OR MIT | https://github.com/tauri-apps/tauri |
| `tauri-plugin-better-auth` | 0.1.8 | MIT | https://crates.io/crates/tauri-plugin-better-auth |
| `tauri-plugin-deep-link` | 2.6.3 | Apache-2.0 OR MIT | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-dialog` | 2.9.0 | Apache-2.0 OR MIT | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-fs` | 2.8.0 | Apache-2.0 OR MIT | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-log` | 2.10.2 | Apache-2.0 OR MIT | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-notification` | 2.8.1 | Apache-2.0 OR MIT | https://crates.io/crates/tauri-plugin-notification |
| `tauri-plugin-opener` | 2.7.3 | Apache-2.0 OR MIT | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-process` | 2.4.0 | Apache-2.0 OR MIT | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-single-instance` | 2.5.5 | Apache-2.0 OR MIT | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-updater` | 2.14.1 | Apache-2.0 OR MIT | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-window-state` | 2.5.1 | Apache-2.0 OR MIT | https://github.com/tauri-apps/plugins-workspace |
| `tauri-specta` | 2.0.0-rc.30 | MIT | https://github.com/specta-rs/tauri-specta |
| `tempfile` | 3.27.0 | MIT OR Apache-2.0 | https://github.com/Stebalien/tempfile |
| `thiserror` | 2.0.21 | MIT OR Apache-2.0 | https://github.com/dtolnay/thiserror |
| `tokio` | 1.54.2 | MIT | https://github.com/tokio-rs/tokio |
| `tokio-tungstenite` | 0.30.0 | MIT | https://github.com/snapview/tokio-tungstenite |
| `tokio-util` | 0.7.20 | MIT | https://github.com/tokio-rs/tokio |
| `toml` | 1.2.3+spec-1.1.0 | MIT OR Apache-2.0 | https://github.com/toml-rs/toml |
| `url` | 2.5.9 | MIT OR Apache-2.0 | https://github.com/servo/rust-url |
| `urlencoding` | 2.1.3 | MIT | https://github.com/kornelski/rust_urlencoding |
| `uuid` | 1.29.3 | Apache-2.0 OR MIT | https://github.com/uuid-rs/uuid |
| `walkdir` | 3.1.1 | Unlicense OR MIT | https://github.com/BurntSushi/walkdir |
| `webkit2gtk` | 3.1.0 | MIT | https://crates.io/crates/webkit2gtk |
| `webview2-com` | 0.39.1 | MIT | https://github.com/wravery/webview2-rs |
| `which` | 8.0.7 | MIT | https://github.com/harryfei/which-rs |
| `windows` | 0.62.2 | MIT OR Apache-2.0 | https://github.com/microsoft/windows-rs |
| `windows-sys` | 0.101.0 | MIT OR Apache-2.0 | https://crates.io/crates/windows-sys |
| `winreg` | 0.56.0 | MIT | https://github.com/gentoo90/winreg-rs |
| `wry` | 0.58.2 | Apache-2.0 OR MIT | https://crates.io/crates/wry |
| `zip` | 9.9.0 | MIT | https://github.com/zip-rs/zip2 |
| `zstd` | 0.14.5 | BSD-3-Clause | https://github.com/gyscos/zstd-rs |

## 5. 需要特别说明的许可证

### 5.1 AGPL-3.0-or-later

`codemirror-lang-latex` 0.6.2 以 **AGPL-3.0-or-later** 发布，用于 Markdown 编辑器的 LaTeX 语法高亮。其完整源码与许可证见上游仓库：<https://github.com/texlyre/codemirror-lang-latex>。

Agentero 以 MIT 许可证分发。分发该组件（无论是否修改）时均需遵守 AGPL 的源码提供义务；若修改后作为网络服务提供，还需向网络用户提供对应源码。维护者应在每次发行前复核该依赖的合规性；如后续替换为兼容许可证的实现，请同步更新本节。

### 5.2 MPL-2.0

以下组件以 MPL-2.0 发布（部分为双许可证）：

| 组件 | 使用方式 | 说明 |
| --- | --- | --- |
| `dompurify` | 运行时（前端） | `MPL-2.0 OR Apache-2.0`，本项目按 Apache-2.0 使用 |
| `resvg` / `usvg` / `cssparser` / `selectors` | 运行时（经 `liteparse` 间接引入） | MPL-2.0；未修改上游源码 |
| `lightningcss` | 构建期 | MPL-2.0；不随发行物分发 |

MPL-2.0 是文件级 copyleft：使用未修改的上游文件不要求开源本项目，但分发时需保留许可证与源码获取方式。上游源码可通过上表链接获取。

### 5.3 OFL-1.1（字体）

`@fontsource-variable/geist` 与 EmbedPDF 的 `@embedpdf/fonts-*` 使用 SIL Open Font License 1.1。字体文件可以随应用分发，但不得单独售卖，也不得使用上游保留字体名称发布修改版。许可证全文见 <https://openfontlicense.org/>。

### 5.4 Apache-2.0

大量组件使用 Apache-2.0，包括 Tauri、ONNX Runtime、Tesseract、`liteparse`、`rmcp`、`ai`、`streamdown` 与部分 ACP Adapter。分发时应保留版权声明、许可证副本与上游 `NOTICE` 文件（如有）。许可证全文见 <https://www.apache.org/licenses/LICENSE-2.0>。

### 5.5 BSD-3-Clause / BSD-2-Clause

PDFium、`ed25519-dalek`、`encoding_rs` 使用 BSD-3-Clause；Leptonica 使用 BSD-2-Clause。分发二进制时需在文档或关于页面中保留版权声明、条件与免责声明。

## 6. 如何获取完整依赖清单

本项目不手工维护全部传递依赖。需要审计时，请使用锁文件与包管理器生成：

```bash
# 前端生产依赖（名称、版本、许可证）
pnpm licenses list --prod

# Rust 依赖（名称、版本、许可证、来源）
cargo metadata --format-version 1

# 内置 ACP Adapter 的依赖树
find src-tauri/adapters/node_modules -maxdepth 3 -name package.json
```

GitHub 也会根据 `pnpm-lock.yaml` 与 `Cargo.lock` 自动生成依赖图，可在仓库的 **Insights → Dependency graph** 中查看。

## 7. 更正与咨询

如果发现遗漏、版本不一致或许可证标注错误，欢迎提交 Issue：<https://github.com/poco-ai/Agentero/issues>。

本文件不构成法律意见。对外分发二进制前，建议由维护者或法务确认许可证义务是否满足（尤其是 AGPL-3.0-or-later 与 MPL-2.0 组件）。
