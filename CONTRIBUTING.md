# 参与贡献

报告问题时，请写明操作系统、Agentero 版本和复现步骤，并附上去掉敏感信息的错误提示。较大的功能或架构改动，请先开 Issue 讨论范围。文档、翻译和小修复可以直接提 PR。

- [报告问题](https://github.com/poco-ai/agentero/issues/new?template=bug_report.yml)
- [建议功能](https://github.com/poco-ai/agentero/issues/new?template=feature_request.yml)

开发需要 Node.js 22、仓库指定版本的 pnpm 和 Rust stable。macOS 需要 Xcode Command Line Tools，Windows 需要 WebView2，Linux 需要 WebKitGTK 4.1 和 Tauri 的系统依赖。

```sh
pnpm install
pnpm tauri dev
```

## 在 Apple Silicon 上调试 iOS

安装完整的 [Xcode](https://developer.apple.com/xcode/resources/)，首次打开时完成初始化，在 Components 里安装 iOS 模拟器运行时。按 [Tauri 的 iOS 环境说明](https://v2.tauri.app/start/prerequisites/) 安装 CocoaPods 和 Rust 目标。仓库已提交 `src-tauri/gen/apple`，日常调试可直接使用现有工程。

```sh
brew install cocoapods
rustup target add aarch64-apple-ios aarch64-apple-ios-sim
pnpm install --frozen-lockfile
pnpm ios:doctor
pnpm ios:dev
```

`ios:doctor` 会检查 SDK、Xcode 工程并列出可用模拟器。缺少运行时时可用 [Apple 的组件下载命令](https://developer.apple.com/documentation/xcode/downloading-and-installing-additional-xcode-components) `xcodebuild -downloadPlatform iOS`。若已安装运行时但列表为空，在 Xcode 创建一台 iPhone 模拟器。可将列表中的设备名作为参数传给 `pnpm ios:dev`。调试真机时另需配置开发签名。

调试时保留运行 `pnpm ios:dev` 的终端。开发版从 Vite 加载前端，关闭开发服务器后会无法访问页面。联调时用桌面应用打开测试用本地知识库，开启 **设置 → 移动端访问**。使用系统打开桌面生成的配对链接，或点 **输入配对链接** 粘贴。核对验证码，按需选择写入和 Agent 权限后批准。请同步升级两端，旧手机的通用写入接口已移除。旧配对沿用原有权限，需要限定权限时请先撤销再重新配对。

可从 iOS 快捷指令打开 `agentero://collect?text=10.1234%2Fexample` 预填收集框，参数使用 URL 编码。手机确认后才会提交。离线条目需要在重新连接后手动发送。测试时不要把真实配对链接放进日志、截图或提交。

浏览器访问 `pnpm dev` 打印的地址并追加 `?mobilePreview=1` 可预览未配对界面。原生配对、Keychain 和重连需要在模拟器或真机验证。

## 提交

提交前阅读 [AGENTS.md](AGENTS.md)，运行覆盖本次改动的检查，保留仓库的提交钩子。PR 写清触发场景、修改后的行为和验证结果。

提交即表示你同意自己的改动以 [MIT License](LICENSE) 随本项目发布。
