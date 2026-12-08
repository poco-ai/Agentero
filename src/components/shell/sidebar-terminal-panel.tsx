/**
 * Right-rail terminal: xterm.js in the webview, a real PTY in the Host.
 *
 * One panel owns one shell. Closing the panel kills it; switching rail tabs
 * keeps it alive because Dockview renders rail panels eagerly. Output is pulled
 * one chunk at a time and xterm's write callback gates the next read, so a
 * flooding command cannot outrun the renderer.
 */

import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import type { IDockviewPanelProps } from "dockview-react";
import { RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/core/notify";
import { openExternalUrl } from "@/lib/core/open-external";
import type { SidebarPanelParams } from "@/lib/shell/sidebar-tabs";
import { uiStore } from "@/lib/shell/ui-store";
import {
	decodeTerminalData,
	killTerminal,
	readTerminal,
	resizeTerminal,
	spawnTerminal,
	writeTerminal,
} from "@/lib/terminal/ipc";
import {
	terminalFontFamily,
	terminalTheme,
	watchTerminalTheme,
} from "@/lib/terminal/theme";

import "@xterm/xterm/css/xterm.css";

const SCROLLBACK_LINES = 5_000;
const TERMINAL_FONT_SIZE = 12;
const FIT_DEBOUNCE_MS = 70;
/** A disposed xterm can drop the write callback; never wedge the pump on it. */
const WRITE_CALLBACK_TIMEOUT_MS = 1_000;

function isMacPlatform(): boolean {
	return /Mac|iPhone|iPad|iPod/.test(navigator.platform);
}

async function copyText(text: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		// WKWebView can reject the async clipboard without a user gesture.
		const area = document.createElement("textarea");
		area.value = text;
		area.setAttribute("readonly", "");
		area.style.position = "fixed";
		area.style.opacity = "0";
		document.body.appendChild(area);
		area.select();
		try {
			document.execCommand("copy");
		} finally {
			area.remove();
		}
	}
}

function loadGpuRenderer(term: Terminal): void {
	try {
		const webgl = new WebglAddon();
		webgl.onContextLoss(() => {
			webgl.dispose();
		});
		term.loadAddon(webgl);
	} catch {
		// WebGL2 is unavailable (or the context was lost); the DOM renderer is
		// the fallback and stays perfectly usable in a narrow rail.
	}
}

function SidebarTerminal(props: IDockviewPanelProps<SidebarPanelParams>) {
	const { api, params } = props;
	const { t } = useTranslation("app");
	// Keep the effect independent of the translator identity: a language
	// change must not restart a running shell.
	const tRef = useRef(t);
	tRef.current = t;
	const hostRef = useRef<HTMLDivElement>(null);
	const termRef = useRef<Terminal | null>(null);
	const [generation, setGeneration] = useState(0);
	// `null` while the shell runs; the exit code (or -1) after it stops.
	const [exitCode, setExitCode] = useState<number | null>(null);
	const cwd =
		params.target.kind === "terminal" ? (params.target.cwd ?? null) : null;

	// `generation` is the restart trigger; the effect body does not read it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: restart re-runs the shell
	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		let disposed = false;
		let sessionId: string | null = null;
		let sessionRef: string | null = null;
		let pendingInput: string[] = [];
		let exited = false;
		let frame = 0;
		let fitTimer = 0;
		let focusTimer = 0;
		let writeTimer = 0;
		let settleWrite: (() => void) | null = null;
		let inputChain: Promise<unknown> = Promise.resolve();

		setExitCode(null);

		const term = new Terminal({
			cursorBlink: true,
			fontFamily: terminalFontFamily(),
			fontSize: TERMINAL_FONT_SIZE,
			lineHeight: 1.2,
			macOptionIsMeta: true,
			rightClickSelectsWord: true,
			scrollback: SCROLLBACK_LINES,
			theme: terminalTheme(),
			// Keep the rail's own background showing through the viewport.
			allowTransparency: false,
		});
		termRef.current = term;

		const fitAddon = new FitAddon();
		term.loadAddon(fitAddon);
		term.loadAddon(
			new WebLinksAddon((event, uri) => {
				event.preventDefault();
				openExternalUrl(uri);
			}),
		);
		term.open(host);
		loadGpuRenderer(term);

		const applyTheme = () => {
			term.options.theme = terminalTheme();
		};
		const stopTheme = watchTerminalTheme(applyTheme);

		const fitTerminal = () => {
			if (disposed) return;
			const { width, height } = host.getBoundingClientRect();
			// Dockview lays inactive groups out at zero size; fitting there would
			// collapse the grid to its minimum.
			if (width < 80 || height < 40) return;
			try {
				fitAddon.fit();
			} catch {
				// The renderer may still be measuring; the next resize retries.
			}
		};
		fitTerminal();
		void document.fonts?.ready.then(() => fitTerminal());

		/**
		 * xterm only accepts keys while its hidden textarea owns focus. Clicking
		 * the Dockview tab focuses the tab button, not the terminal, so every
		 * activation path funnels through here with one trailing retry.
		 */
		const focusTerminal = () => {
			if (disposed || !api.isVisible) return;
			term.focus();
		};
		const focusTerminalSoon = () => {
			if (disposed) return;
			requestAnimationFrame(focusTerminal);
			window.clearTimeout(focusTimer);
			focusTimer = window.setTimeout(focusTerminal, 60);
		};

		// Clicking the panel's padding (or any empty area below the screen) must
		// focus the terminal too, not just clicks on xterm's own canvas.
		const focusFromPointer = () => focusTerminal();
		host.addEventListener("pointerdown", focusFromPointer, true);

		const scheduleFit = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				window.clearTimeout(fitTimer);
				fitTimer = window.setTimeout(fitTerminal, FIT_DEBOUNCE_MS);
			});
		};
		const observer = new ResizeObserver(scheduleFit);
		observer.observe(host);

		const resizeSub = term.onResize(({ cols, rows }) => {
			if (disposed || !sessionRef) return;
			void resizeTerminal(sessionRef, cols, rows).catch(() => {});
		});

		const sendInput = (data: string) => {
			const id = sessionRef;
			if (!id) return;
			// Each invoke is its own async task; chaining keeps keystroke order
			// deterministic instead of relying on lock acquisition order.
			inputChain = inputChain
				.then(() => writeTerminal(id, data))
				.catch(() => {});
		};

		const dataSub = term.onData((data) => {
			if (disposed || exited) return;
			if (!sessionRef) {
				pendingInput.push(data);
				return;
			}
			sendInput(data);
		});

		const titleSub = term.onTitleChange((title) => {
			const label = title.trim().slice(0, 120);
			if (label) api.setTitle(label);
		});

		// Cmd+C (or Ctrl+C with a selection) copies instead of reaching the
		// shell; without a selection Ctrl+C stays SIGINT.
		term.attachCustomKeyEventHandler((event) => {
			if (event.type !== "keydown") return true;
			const copyModifier = isMacPlatform() ? event.metaKey : event.ctrlKey;
			if (
				copyModifier &&
				event.key.toLowerCase() === "c" &&
				term.hasSelection()
			) {
				event.preventDefault();
				void copyText(term.getSelection());
				return false;
			}
			return true;
		});

		const activeSub = api.onDidActiveChange(({ isActive }) => {
			if (isActive) focusTerminalSoon();
		});

		const focusSub = api.onDidFocusChange(({ isFocused }) => {
			if (isFocused) focusTerminalSoon();
		});

		const visibilitySub = api.onDidVisibilityChange(({ isVisible }) => {
			if (!isVisible || disposed) return;
			requestAnimationFrame(() => {
				fitTerminal();
				focusTerminalSoon();
			});
		});

		// Re-focus when the rail reopens; the toggle button keeps focus
		// otherwise, and the first keystroke would land nowhere.
		const railSub = uiStore.subscribe((state, previous) => {
			if (state.rightSidebarOpen && !previous.rightSidebarOpen) {
				focusTerminalSoon();
			}
		});

		if (api.isActive) focusTerminalSoon();

		const writeChunk = (bytes: Uint8Array) =>
			new Promise<void>((resolve) => {
				let settled = false;
				const settle = () => {
					if (settled) return;
					settled = true;
					settleWrite = null;
					window.clearTimeout(writeTimer);
					resolve();
				};
				settleWrite = settle;
				writeTimer = window.setTimeout(settle, WRITE_CALLBACK_TIMEOUT_MS);
				term.write(bytes, settle);
			});

		const pump = async (id: string) => {
			while (!disposed) {
				let chunk: Awaited<ReturnType<typeof readTerminal>>;
				try {
					chunk = await readTerminal(id);
				} catch (error) {
					if (!disposed) {
						term.write(`\r\n\x1b[31m${errorText(error)}\x1b[0m\r\n`);
					}
					return;
				}
				if (disposed) return;
				if (chunk.data) {
					await writeChunk(decodeTerminalData(chunk.data));
				}
				if (chunk.exited) {
					exited = true;
					term.options.disableStdin = true;
					const message =
						chunk.exitCode === null
							? tRef.current("sidebarTabs.terminalExitedUnknown")
							: tRef.current("sidebarTabs.terminalExited", {
									code: chunk.exitCode,
								});
					term.write(`\r\n\x1b[2m${message}\x1b[0m\r\n`);
					setExitCode(chunk.exitCode ?? -1);
					return;
				}
			}
		};

		void (async () => {
			try {
				const result = await spawnTerminal({
					cols: term.cols,
					rows: term.rows,
					cwd,
				});
				if (disposed) {
					void killTerminal(result.id).catch(() => {});
					return;
				}
				sessionId = result.id;
				sessionRef = result.id;
				if (pendingInput.length) {
					const buffered = pendingInput.join("");
					pendingInput = [];
					sendInput(buffered);
				}
				if (api.isActive) focusTerminalSoon();
				void pump(result.id);
			} catch (error) {
				if (disposed) return;
				const message = errorText(error);
				term.write(`\r\n\x1b[31m${message}\x1b[0m\r\n`);
				notifyError(message);
			}
		})();

		return () => {
			disposed = true;
			cancelAnimationFrame(frame);
			window.clearTimeout(fitTimer);
			window.clearTimeout(focusTimer);
			window.clearTimeout(writeTimer);
			settleWrite?.();
			host.removeEventListener("pointerdown", focusFromPointer, true);
			railSub();
			observer.disconnect();
			resizeSub.dispose();
			dataSub.dispose();
			titleSub.dispose();
			activeSub.dispose();
			focusSub.dispose();
			visibilitySub.dispose();
			stopTheme();
			term.dispose();
			termRef.current = null;
			const id = sessionRef ?? sessionId;
			sessionRef = null;
			sessionId = null;
			if (id) void killTerminal(id).catch(() => {});
		};
	}, [api, cwd, generation]);

	return (
		<div
			data-sidebar-view={api.id}
			data-terminal=""
			className="relative h-full min-h-0 w-full overflow-hidden bg-sidebar"
		>
			<div ref={hostRef} className="agentero-terminal h-full w-full" />
			{exitCode !== null ? (
				<div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center pb-2">
					<Button
						type="button"
						size="sm"
						variant="secondary"
						className="pointer-events-auto shadow-sm"
						onClick={() => setGeneration((value) => value + 1)}
					>
						<RotateCcw className="size-3.5" aria-hidden />
						{t("sidebarTabs.terminalRestart")}
					</Button>
				</div>
			) : null}
		</div>
	);
}

export { SidebarTerminal };
