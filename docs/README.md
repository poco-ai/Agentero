# Agentero 用户文档

Fumadocs + Next.js 静态站，内容在 `content/docs`，配图在 `public/assets`。

```sh
pnpm install
pnpm dev
pnpm build
```

`pnpm build` 输出到 `out/`。Cloudflare Pages 使用根目录 `docs`、构建命令 `pnpm install && pnpm build`、输出目录 `out`。站点地址是 `https://docs.agentero.app`，旧的 `/usage/.../` 路径保持不变。
