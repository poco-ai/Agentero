import { useLayoutEffect, useState } from "react";

export const WORK_STATUS_PANEL_WIDTH = 320;
export const WORK_STATUS_MIN_SECTION_WIDTH = WORK_STATUS_PANEL_WIDTH + 8 + 600;

export function useWideWorkStatusPanel(
	enabled: boolean,
	workspace = false,
): {
	sectionRef: (node: HTMLElement | null) => void;
	visible: boolean;
} {
	const [section, setSection] = useState<HTMLElement | null>(null);
	const [wideEnough, setWideEnough] = useState(false);

	useLayoutEffect(() => {
		if (!enabled || !section) return;

		const measure = () => {
			const rem = Number.parseFloat(
				getComputedStyle(document.documentElement).fontSize,
			);
			const minimum = workspace ? 71.5 * rem : WORK_STATUS_MIN_SECTION_WIDTH;
			setWideEnough(section.clientWidth >= minimum);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(section);
		const rootObserver = new MutationObserver(measure);
		rootObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["style"],
		});
		return () => {
			observer.disconnect();
			rootObserver.disconnect();
		};
	}, [enabled, section, workspace]);

	return { sectionRef: setSection, visible: enabled && wideEnough };
}
