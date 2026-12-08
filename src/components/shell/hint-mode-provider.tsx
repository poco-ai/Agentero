import {
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useSettings } from "@/hooks/use-app-stores";
import { activateHintTarget } from "@/lib/keyboard/hint-activate";
import {
	assignHintLabels,
	HINT_MODIFIER_KEYS,
	hintKeyFromEvent,
	matchHintLabel,
} from "@/lib/keyboard/hint-labels";
import {
	collectHintTargets,
	type HintTarget,
} from "@/lib/keyboard/hint-targets";
import { forwardListVimKey } from "@/lib/keyboard/list-vim-keys";
import { isKeyboardInput, topKeyboardModal } from "@/lib/keyboard/ownership";
import { loadSettings } from "@/lib/settings";

type HintSession = {
	targets: HintTarget[];
	labels: string[];
	query: string;
};

function selectionIsCollapsed(doc: Document): boolean {
	const selection = doc.defaultView?.getSelection();
	return !selection || selection.isCollapsed || !selection.toString().trim();
}

/** Global, ephemeral F-key target hints. Targets are scoped to this document. */
export function HintModeProvider({ children }: { children: ReactNode }) {
	const { t } = useTranslation("app");
	const enabled = useSettings((settings) => settings.hintModeEnabled);
	const vimMode = useSettings((settings) => settings.vimMode);
	const [session, setSession] = useState<HintSession | null>(null);
	const sessionRef = useRef(session);
	sessionRef.current = session;

	// Turning either switch off must also dismiss labels that are already up.
	useEffect(() => {
		if (!enabled || !vimMode) setSession(null);
	}, [enabled, vimMode]);

	useEffect(() => {
		const doc = document;
		const exit = () => {
			setSession(null);
		};
		const enter = () => {
			// Only real modals own the scan scope. PDF / hover cards are
			// `role="dialog" aria-modal="false"`: they float over the window and
			// must not blank out every other hint target while open.
			const modal = topKeyboardModal(doc);
			const root =
				modal && modal.getAttribute("aria-modal") !== "false"
					? modal
					: doc.body;
			const targets = collectHintTargets(root);
			const labels = assignHintLabels(targets.length);
			setSession({ targets, labels, query: "" });
		};
		const onKeyDown = (event: KeyboardEvent) => {
			// Read the module cache rather than a render-time ref: cross-window
			// settings broadcasts land here even if React has not re-rendered.
			const { hintModeEnabled, vimMode: vimOn } = loadSettings();
			// j/k move inside an open dropdown list or a focused tree. Skip while a
			// hint session is open (letters are labels) or while typing.
			if (
				vimOn &&
				!sessionRef.current &&
				!event.isComposing &&
				!isKeyboardInput(event.target) &&
				forwardListVimKey(event, doc)
			) {
				event.preventDefault();
				event.stopImmediatePropagation();
				return;
			}
			if (event.repeat) return;
			const current = sessionRef.current;
			if (!current) {
				if (
					!hintModeEnabled ||
					!vimOn ||
					event.isComposing ||
					event.metaKey ||
					event.ctrlKey ||
					event.altKey ||
					isKeyboardInput(event.target) ||
					hintKeyFromEvent(event) !== "f" ||
					!selectionIsCollapsed(doc)
				) {
					return;
				}
				event.preventDefault();
				event.stopImmediatePropagation();
				enter();
				return;
			}
			// A held modifier types the label; it does not cancel the session.
			// Shift+A arrives as a Shift keydown followed by an "A" keydown, and
			// treating the first one as unknown input made every badge disappear.
			if (HINT_MODIFIER_KEYS.has(event.key)) return;
			if (event.metaKey || event.ctrlKey || event.altKey) {
				exit();
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopImmediatePropagation();
				exit();
				return;
			}
			// F is the hint-mode toggle. Reserve it while a session is open so a
			// second press dismisses the labels instead of being treated as a label
			// character.
			if (hintKeyFromEvent(event) === "f") {
				event.preventDefault();
				event.stopImmediatePropagation();
				exit();
				return;
			}
			if (event.key === "Backspace") {
				event.preventDefault();
				event.stopImmediatePropagation();
				setSession({ ...current, query: current.query.slice(0, -1) });
				return;
			}
			const key = hintKeyFromEvent(event);
			if (!key) {
				exit();
				return;
			}
			event.preventDefault();
			event.stopImmediatePropagation();
			const query = current.query + key;
			const match = matchHintLabel(query, current.labels);
			if (match.kind === "unique") {
				const target = current.targets[match.index]?.element;
				exit();
				if (!target?.isConnected) return;
				activateHintTarget(target);
				return;
			}
			// Unknown keys keep the current prefix so the labels stay readable.
			if (match.kind === "partial") setSession({ ...current, query });
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, []);

	// Only a live set of labels needs to watch the document for removals.
	// Typing a partial label leaves this set and its listeners intact.
	const targets = session?.targets;
	useLayoutEffect(() => {
		if (!targets) return;
		const onCancel = () => setSession(null);
		const observer = new MutationObserver(() => {
			if (targets.some(({ element }) => !element.isConnected)) onCancel();
		});
		observer.observe(document.body, { childList: true, subtree: true });
		window.addEventListener("scroll", onCancel, true);
		window.addEventListener("resize", onCancel);
		window.addEventListener("blur", onCancel);
		window.addEventListener("pointerdown", onCancel, true);
		return () => {
			observer.disconnect();
			window.removeEventListener("scroll", onCancel, true);
			window.removeEventListener("resize", onCancel);
			window.removeEventListener("blur", onCancel);
			window.removeEventListener("pointerdown", onCancel, true);
		};
	}, [targets]);

	return (
		<>
			{children}
			{session
				? createPortal(
						<div
							aria-hidden="true"
							className="pointer-events-none fixed inset-0 z-[var(--z-hint-overlay,999)]"
						>
							{session.targets.map((target, index) => {
								const label = session.labels[index];
								const matched = label.startsWith(session.query);
								// The typed prefix is already spent, keep the remaining key
								// characters as the only prominent part of the badge.
								const typed = matched ? session.query.length : 0;
								return (
									<span
										key={`${label}-${target.element.dataset.hint ?? index}`}
										className="absolute rounded border border-amber-500/80 bg-amber-200/95 px-1.5 py-0.5 font-mono font-semibold text-[11px] text-amber-950 tracking-wide shadow-sm dark:bg-amber-800/95 dark:text-amber-50"
										style={{
											opacity: matched ? 1 : 0.15,
											left: target.rect.left,
											top: target.rect.top,
										}}
									>
										{typed > 0 ? (
											<span className="text-amber-700/60 dark:text-amber-200/50">
												{label.slice(0, typed)}
											</span>
										) : null}
										{label.slice(typed)}
									</span>
								);
							})}
						</div>,
						document.body,
					)
				: null}
			<div aria-live="polite" className="sr-only">
				{targets ? t("navigator.hintTargets", { count: targets.length }) : ""}
			</div>
		</>
	);
}
