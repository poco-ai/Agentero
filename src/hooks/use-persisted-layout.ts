/**
 * Reusable React hooks for persisted chrome sub-panels and horizontal splits.
 */

import { useCallback, useRef } from "react";
import { useChromeLayoutStore } from "@/hooks/use-app-stores";
import {
	getChromeLayout,
	type SubPanelLayouts,
	setTexSplitRatio,
} from "@/lib/layout";

export function useChromePanel<K extends keyof SubPanelLayouts>(
	key: K,
): SubPanelLayouts[K] {
	return useChromeLayoutStore((s) => s.chrome.panels[key]);
}

export function usePersistedSplit(
	key: "texSplitRatio",
	primaryPanelId: string,
	defaultPct = 58,
) {
	const initialRatio = getChromeLayout().panels[key];
	const initialPrimaryPct = useRef(
		Math.round(
			(Number.isFinite(initialRatio) ? initialRatio : defaultPct / 100) * 100,
		),
	);

	const handleLayoutChanged = useCallback(
		(layout: Record<string, number>, meta: { isUserInteraction: boolean }) => {
			if (!meta.isUserInteraction) return;
			const pct = layout[primaryPanelId];
			if (
				typeof pct !== "number" ||
				!Number.isFinite(pct) ||
				pct <= 0 ||
				pct >= 100
			) {
				return;
			}
			setTexSplitRatio(pct / 100);
		},
		[primaryPanelId],
	);

	return {
		initialPrimaryPct: initialPrimaryPct.current,
		initialSecondaryPct: 100 - initialPrimaryPct.current,
		handleLayoutChanged,
	};
}
