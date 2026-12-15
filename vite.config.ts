/// <reference types="vitest" />

import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;
// @ts-expect-error process is a nodejs global
const port = Number(process.env.TAURI_DEV_PORT) || 1420;

// https://vite.dev/config/
export default defineConfig(async () => ({
	plugins: [react(), tailwindcss()],

	// Use a new URL prefix so WebViews with old immutable prebundles fetch a
	// consistent dependency graph after upgrading the dev server.
	cacheDir: "node_modules/.vite/agentero-dev",

	resolve: {
		alias: {
			"@": path.resolve(import.meta.dirname, "./src"),
		},
	},

	// EmbedPDF ships a PDFium WASM binary + web worker. Emit the wasm as an
	// asset, bundle the worker as an ES module, and keep Vite from pre-bundling
	// these packages (dep-optimize rewrites break their wasm/worker loading).
	assetsInclude: ["**/*.wasm"],
	worker: {
		format: "es",
	},
	optimizeDeps: {
		// Only scan the main desktop entrypoint for dependency pre-bundling.
		entries: ["index.html"],
		// PDFium + ONNX Runtime load wasm/workers; dep-optimize rewrites break them.
		exclude: [
			"@embedpdf/pdfium",
			"@embedpdf/engines",
			"onnxruntime-web",
			"@embedpdf/ai",
			// Do NOT add `@platejs/toc` here even though it is patched in-repo.
			// It imports the CommonJS-only `react-compiler-runtime`
			// (`import { c } from "react-compiler-runtime"`), and only the
			// prebundle step performs the CJS→ESM interop that resolves `c`.
			// Excluding it fails in the webview with
			// "Importing binding name 'c' is not found".
			//
			// The patch still reaches `vite dev` because pnpm resolves the
			// package to its `patch_hash=…` store dir, and the prebundle cache
			// key covers the lockfile — so a patch edit invalidates it.
		],
	},

	test: {
		environment: "node",
		include: ["test/**/*.test.ts"],
		server: {
			deps: {
				// Plate's math package imports KaTeX CSS; Vite must handle it in tests.
				inline: [/@embedpdf\/ai/, /@platejs\/math/],
			},
		},
	},

	// Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
	//
	// 1. prevent Vite from obscuring rust errors
	clearScreen: false,
	// 2. tauri expects a fixed port, fail if that port is not available
	server: {
		port,
		strictPort: true,
		// iOS Simulator reaches the Mac dev server through the local network
		// bridge; binding only to loopback makes localhost:1420 unreachable.
		host: host || "0.0.0.0",
		// WebViews persist the HTTP cache across dev sessions on the same port.
		// Do not let a cached dependency outlive a rebuilt prebundle.
		headers: { "Cache-Control": "no-store" },
		hmr: host
			? {
					protocol: "ws",
					host,
					port: port + 1,
				}
			: undefined,
		watch: {
			// 3. tell Vite to ignore the Rust host and its build artifacts.
			//    `target/` holds thousands of generated files; watching it can
			//    exhaust the system inotify limit (ENOSPC) during `tauri dev`.
			ignored: ["**/src-tauri/**", "**/target/**"],
		},
	},
}));
