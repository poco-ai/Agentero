import { useEffect, useState } from "react";

/**
 * The rail is a sibling of the conversation, so it may only mount when the
 * session itself is wide enough to keep a comfortable chat column next to it.
 * Measuring the session (not the window) keeps the decision right for Dockview
 * tabs, which can be any size.
 */

/** Card width plus its right padding. */
export const WORK_STATUS_PANEL_WIDTH = 320;

/** Breathing room between the conversation and the rail. */
const WORK_STATUS_PANEL_GAP = 8;

/** Below this the transcript/composer starts to feel cramped. */
const WORK_STATUS_MIN_CHAT_WIDTH = 600;

export const WORK_STATUS_MIN_SECTION_WIDTH =
	WORK_STATUS_PANEL_WIDTH + WORK_STATUS_PANEL_GAP + WORK_STATUS_MIN_CHAT_WIDTH;

/**
 * Observe a session element's width and report whether the rail fits.
 * Returns a ref callback for the element and the gated visibility flag.
 */
export function useWideWorkStatusPanel(enabled: boolean): {
	sectionRef: (node: HTMLElement | null) => void;
	visible: boolean;
} {
	const [section, setSection] = useState<HTMLElement | null>(null);
	const [wideEnough, setWideEnough] = useState(false);

	useEffect(() => {
		if (!enabled || !section) return undefined;

		const measure = (width: number) => {
			setWideEnough(width >= WORK_STATUS_MIN_SECTION_WIDTH);
		};
		measure(section.getBoundingClientRect().width);

		if (typeof ResizeObserver === "undefined") {
			const onResize = () => measure(section.getBoundingClientRect().width);
			window.addEventListener("resize", onResize);
			return () => window.removeEventListener("resize", onResize);
		}

		const observer = new ResizeObserver((entries) => {
			const rect = entries[0]?.contentRect;
			if (rect) measure(rect.width);
		});
		observer.observe(section);
		return () => observer.disconnect();
	}, [enabled, section]);

	return { sectionRef: setSection, visible: enabled && wideEnough };
}
