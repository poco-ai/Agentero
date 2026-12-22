import { useTheme } from "next-themes";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/shared/empty-state";
import { commands, type HtmlPreviewGrant } from "@/generated/bindings";
import { useSettings } from "@/hooks/use-app-stores";
import { useIframeDragShield } from "@/hooks/use-iframe-drag-shield";
import { cn } from "@/lib/core/utils";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { UI_THEME_STYLE_ID } from "@/lib/ui/theme";
import {
	isLocalHtmlThemeRequest,
	postHostPreviewTheme,
	readHostPreviewTheme,
} from "@/lib/web-view/html-preview-theme";
import {
	LOCAL_HTML_SANDBOX,
	localHtmlPreviewUrl,
} from "@/lib/web-view/html-preview-url";

type LocalHtmlViewerProps = {
	/** Absolute vault path of the `.html` file. */
	path: string;
	initialGrant?: HtmlPreviewGrant;
	/** Bumped when the file changes on disk so the frame refetches. */
	reloadKey: number;
	title?: string;
	className?: string;
};

type Grant = { path: string; token: string; name: string };

/**
 * Sandboxed preview of a vault HTML file.
 *
 * The frame loads `agentero-html://`, not `srcdoc`, and its sandbox is only
 * `allow-scripts`. Remote paper pages stay on `HtmlViewer`.
 */
export function LocalHtmlViewer({
	path,
	initialGrant,
	reloadKey,
	title,
	className,
}: LocalHtmlViewerProps) {
	const { t } = useTranslation("viewer");
	const { resolvedTheme } = useTheme();
	const uiTheme = useSettings((s) => s.uiTheme);
	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const grantRef = useRef<Grant | null>(
		initialGrant ? { path, ...initialGrant } : null,
	);
	const [src, setSrc] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);
	const dragShield = useIframeDragShield();

	const syncThemeToFrame = useCallback(() => {
		postHostPreviewTheme(
			iframeRef.current?.contentWindow,
			readHostPreviewTheme({ uiTheme, resolvedTheme }),
		);
	}, [uiTheme, resolvedTheme]);

	useEffect(() => {
		if (!src) return;
		syncThemeToFrame();

		let frameId: number | null = null;
		const scheduleSync = () => {
			if (frameId !== null) return;
			frameId = window.requestAnimationFrame(() => {
				frameId = null;
				syncThemeToFrame();
			});
		};

		const rootObserver = new MutationObserver(scheduleSync);
		rootObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["class", "style"],
		});

		const headObserver = new MutationObserver((mutations) => {
			for (const mutation of mutations) {
				if (
					mutation.target instanceof HTMLElement &&
					mutation.target.id === UI_THEME_STYLE_ID
				) {
					scheduleSync();
					return;
				}
				for (const node of [...mutation.addedNodes, ...mutation.removedNodes]) {
					if (node instanceof HTMLElement && node.id === UI_THEME_STYLE_ID) {
						scheduleSync();
						return;
					}
				}
			}
		});
		if (document.head) {
			headObserver.observe(document.head, {
				childList: true,
				subtree: true,
				characterData: true,
			});
		}

		const onMessage = (event: MessageEvent) => {
			if (
				event.source === iframeRef.current?.contentWindow &&
				isLocalHtmlThemeRequest(event.data)
			) {
				syncThemeToFrame();
			}
		};
		window.addEventListener("message", onMessage);

		return () => {
			rootObserver.disconnect();
			headObserver.disconnect();
			window.removeEventListener("message", onMessage);
			if (frameId !== null) {
				window.cancelAnimationFrame(frameId);
			}
		};
	}, [src, syncThemeToFrame]);

	useEffect(() => {
		let cancelled = false;
		const cached = grantRef.current;
		const sameFile = cached?.path === path ? cached : null;
		if (!sameFile) setSrc(null);
		setFailed(false);
		void (async () => {
			try {
				const grant =
					sameFile ??
					(await callCommand(() => commands.htmlPreviewGrant({ path })));
				if (cancelled) return;
				grantRef.current = { path, token: grant.token, name: grant.name };
				setSrc(localHtmlPreviewUrl(grant.token, grant.name, reloadKey));
			} catch {
				if (cancelled) return;
				grantRef.current = null;
				setSrc(null);
				setFailed(true);
				notifyError(t("html.localFailed"));
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [path, reloadKey, t]);

	if (failed || !src) {
		return (
			<EmptyState className={className}>
				{failed ? t("html.localFailed") : null}
			</EmptyState>
		);
	}

	return (
		<div
			className={cn(
				"relative h-full min-h-0 w-full min-w-0 overflow-hidden bg-background",
				className,
			)}
		>
			<iframe
				title={title || t("html.localTitle")}
				src={src}
				sandbox={LOCAL_HTML_SANDBOX}
				referrerPolicy="no-referrer"
				ref={iframeRef}
				onLoad={syncThemeToFrame}
				className={cn(
					"absolute inset-0 block h-full w-full border-0 bg-background",
					dragShield && "pointer-events-none",
				)}
			/>
		</div>
	);
}
