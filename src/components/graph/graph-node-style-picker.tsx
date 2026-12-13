import { useId } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/core/utils";
import type { GraphNodeStyle } from "@/lib/graph";

export interface GraphNodeStylePickerProps {
	value: GraphNodeStyle;
	onChange: (next: GraphNodeStyle) => void;
}

const MINI_DOT_GRID_STYLE: React.CSSProperties = {
	backgroundImage:
		"radial-gradient(color-mix(in oklch, var(--foreground) 11%, transparent) 0.9px, transparent 0.9px)",
	backgroundSize: "8px 8px",
};

const STYLE_OPTIONS: ReadonlyArray<{
	value: GraphNodeStyle;
	labelKey:
		| "sidebarGraph.styleDualRing"
		| "sidebarGraph.styleYearBubble"
		| "sidebarGraph.styleCompactPill"
		| "sidebarGraph.styleEditorialMono";
}> = [
	{ value: "dual-ring", labelKey: "sidebarGraph.styleDualRing" },
	{ value: "year-bubble", labelKey: "sidebarGraph.styleYearBubble" },
	{ value: "compact-pill", labelKey: "sidebarGraph.styleCompactPill" },
	{ value: "editorial-mono", labelKey: "sidebarGraph.styleEditorialMono" },
];

function DualRingPreviewSvg() {
	return (
		<svg
			viewBox="0 0 108 44"
			className="block h-full w-full"
			aria-hidden="true"
		>
			{/* Note -> Paper bridge edge */}
			<path
				d="M 26 16 Q 40 16 54 23"
				fill="none"
				stroke="currentColor"
				className="text-[#d97706] dark:text-[#f59e0b]"
				strokeWidth="1.15"
				strokeOpacity="0.48"
			/>
			{/* Paper -> Ghost dashed citation edge */}
			<path
				d="M 54 23 Q 69 22 83 28"
				fill="none"
				stroke="currentColor"
				className="text-[#2563eb] dark:text-[#60a5fa]"
				strokeWidth="1.15"
				strokeOpacity="0.45"
				strokeDasharray="2.4 2"
			/>

			{/* Note solid dot (delicate, balanced with Paper outer ring) */}
			<circle
				cx="26"
				cy="16"
				r="3.8"
				fill="currentColor"
				className="text-[#6d5ce7] dark:text-[#a78bfa]"
			/>

			{/* Library paper dual-ring with balanced outer radius + ~55% inner core */}
			<circle
				cx="54"
				cy="23"
				r="7"
				fill="currentColor"
				className="text-[#2563eb] dark:text-[#60a5fa]"
				fillOpacity="0.14"
			/>
			<circle
				cx="54"
				cy="23"
				r="4.4"
				fill="var(--sidebar)"
				stroke="currentColor"
				className="text-[#2563eb] dark:text-[#60a5fa]"
				strokeWidth="1.05"
				strokeOpacity="0.82"
			/>
			<circle
				cx="54"
				cy="23"
				r="2.4"
				fill="currentColor"
				className="text-[#2563eb] dark:text-[#60a5fa]"
			/>
			<circle
				cx="57.3"
				cy="19.7"
				r="1.45"
				fill="currentColor"
				className="text-[#d97706] dark:text-[#f59e0b]"
				stroke="var(--sidebar)"
				strokeWidth="0.75"
			/>

			{/* Ghost dashed hollow circle matching Paper outer radius */}
			<circle
				cx="83"
				cy="28"
				r="4.2"
				fill="var(--sidebar)"
				stroke="var(--muted-foreground)"
				strokeWidth="1.05"
				strokeOpacity="0.72"
				strokeDasharray="2 1.6"
			/>
		</svg>
	);
}

function CompactPillPreviewSvg() {
	return (
		<svg
			viewBox="0 0 108 44"
			className="block h-full w-full"
			aria-hidden="true"
		>
			{/* Connecting curve between note capsule and focused paper pill */}
			<path
				d="M 46 14 Q 58 16 61 23"
				fill="none"
				stroke="currentColor"
				className="text-[#d97706] dark:text-[#f59e0b]"
				strokeWidth="1.15"
				strokeOpacity="0.52"
			/>

			{/* Idle Note full-rounded pill */}
			<rect
				x="9"
				y="7"
				width="42"
				height="13.5"
				rx="6.75"
				fill="var(--card)"
				stroke="var(--border)"
				strokeWidth="1"
			/>
			<circle
				cx="16.2"
				cy="13.75"
				r="2.2"
				fill="currentColor"
				className="text-[#6d5ce7] dark:text-[#a78bfa]"
			/>
			<rect
				x="21.5"
				y="12.6"
				width="22.5"
				height="2.3"
				rx="1.15"
				fill="var(--foreground)"
				fillOpacity="0.62"
			/>

			{/* Focused Paper integrated chip pill */}
			<rect
				x="35"
				y="22"
				width="64"
				height="15"
				rx="4.8"
				fill="currentColor"
				className="text-[#2563eb] dark:text-[#60a5fa]"
			/>
			{/* Crisp paper micro-icon */}
			<rect
				x="40.5"
				y="26.2"
				width="5.4"
				height="6.6"
				rx="1.1"
				fill="none"
				stroke="#ffffff"
				strokeWidth="0.95"
			/>
			<line
				x1="41.9"
				y1="28.6"
				x2="44.5"
				y2="28.6"
				stroke="#ffffff"
				strokeWidth="0.85"
				strokeLinecap="round"
			/>
			<line
				x1="41.9"
				y1="30.4"
				x2="43.9"
				y2="30.4"
				stroke="#ffffff"
				strokeWidth="0.85"
				strokeLinecap="round"
			/>
			{/* Label + monospace year bar */}
			<rect
				x="49.2"
				y="28.3"
				width="30"
				height="2.3"
				rx="1.15"
				fill="#ffffff"
				fillOpacity="0.95"
			/>
			<rect
				x="82.5"
				y="28.5"
				width="10.5"
				height="2"
				rx="1"
				fill="#ffffff"
				fillOpacity="0.62"
			/>
			{/* Top-right amber folded-notes dot */}
			<circle
				cx="98"
				cy="23"
				r="2.1"
				fill="currentColor"
				className="text-[#d97706] dark:text-[#f59e0b]"
				stroke="var(--sidebar)"
				strokeWidth="0.95"
			/>
		</svg>
	);
}

function EditorialMonoPreviewSvg() {
	return (
		<svg
			viewBox="0 0 108 44"
			className="block h-full w-full"
			aria-hidden="true"
		>
			{/* Highlighted brand edge (note -> active paper) */}
			<path
				d="M 24 25 Q 39 18 54 21"
				fill="none"
				stroke="var(--brand)"
				strokeWidth="1.25"
				strokeOpacity="0.72"
			/>
			{/* Calm monochrome resting edge (active paper -> resting paper) */}
			<path
				d="M 54 21 Q 69 20 84 25"
				fill="none"
				stroke="var(--muted-foreground)"
				strokeWidth="1.1"
				strokeOpacity="0.44"
			/>

			{/* Quiet slate Note dot */}
			<circle
				cx="24"
				cy="25"
				r="3.6"
				fill="currentColor"
				className="text-[#525a6b] dark:text-[#9ca3af]"
			/>

			{/* Active soft diamond Paper in brand accent + halo */}
			<path
				d="M 54 10.2 Q 55.7 11.9 64.8 21 Q 63.1 22.7 54 31.8 Q 52.3 30.1 43.2 21 Q 44.9 19.3 54 10.2 Z"
				fill="none"
				stroke="var(--brand)"
				strokeWidth="1.1"
				strokeOpacity="0.34"
			/>
			<path
				d="M 54 13.4 Q 55.2 14.6 61.6 21 Q 60.4 22.2 54 28.6 Q 52.8 27.4 46.4 21 Q 47.6 19.8 54 13.4 Z"
				fill="var(--brand)"
				stroke="var(--brand)"
				strokeWidth="1.2"
			/>
			<circle cx="54" cy="21" r="1.9" fill="#ffffff" />
			<circle
				cx="60.1"
				cy="17.2"
				r="1.7"
				fill="currentColor"
				className="text-[#d97706] dark:text-[#f59e0b]"
			/>

			{/* Resting monochrome outline diamond Paper */}
			<path
				d="M 84 18.6 Q 85 19.6 90.4 25 Q 89.4 26 84 31.4 Q 83 30.4 77.6 25 Q 78.6 24 84 18.6 Z"
				fill="var(--card)"
				stroke="currentColor"
				className="text-[#2e333e] dark:text-[#d4d7df]"
				strokeWidth="1.15"
			/>
			<circle
				cx="84"
				cy="25"
				r="1.5"
				fill="currentColor"
				className="text-[#2e333e] dark:text-[#d4d7df]"
			/>
		</svg>
	);
}

function YearBubblePreviewSvg() {
	const shineId = useId();
	return (
		<svg
			viewBox="0 0 108 44"
			className="block h-full w-full"
			aria-hidden="true"
		>
			<defs>
				<radialGradient id={shineId} cx="32%" cy="30%" r="70%">
					<stop offset="0%" stopColor="#ffffff" stopOpacity="0.42" />
					<stop offset="100%" stopColor="#000000" stopOpacity="0" />
				</radialGradient>
			</defs>

			{/* Warm note bridge edge + citation edges between older & newer bubbles */}
			<path
				d="M 22 28 Q 39 27 59 23"
				fill="none"
				stroke="currentColor"
				className="text-[#d97706] dark:text-[#f59e0b]"
				strokeWidth="1.1"
				strokeOpacity="0.48"
			/>
			<path
				d="M 39 14 Q 50 15 59 23"
				fill="none"
				stroke="currentColor"
				className="text-[#2563eb] dark:text-[#60a5fa]"
				strokeWidth="1.1"
				strokeOpacity="0.45"
			/>
			<path
				d="M 59 23 Q 74 22 87 26"
				fill="none"
				stroke="currentColor"
				className="text-[#2563eb] dark:text-[#60a5fa]"
				strokeWidth="1.05"
				strokeOpacity="0.4"
				strokeDasharray="2.4 2"
			/>

			{/* Warm soft diamond Note */}
			<path
				d="M 22 22.8 Q 22.9 23.7 27.2 28 Q 26.3 28.9 22 33.2 Q 21.1 32.3 16.8 28 Q 17.7 27.1 22 22.8 Z"
				fill="currentColor"
				className="text-[#ea580c] dark:text-[#f59e0b]"
				stroke="var(--card)"
				strokeWidth="1.05"
			/>

			{/* Older paper bubble (airy sky-cyan) */}
			<circle
				cx="39"
				cy="14"
				r="5.4"
				fill="currentColor"
				className="text-[#5db4d9] dark:text-[#7ac7e0]"
			/>
			<circle cx="39" cy="14" r="5.4" fill={`url(#${shineId})`} />
			<circle
				cx="39"
				cy="14"
				r="5.4"
				fill="none"
				stroke="var(--card)"
				strokeWidth="1.05"
			/>

			{/* Newer focused scholarly cobalt paper bubble + focus ring + amber dot */}
			<circle
				cx="59"
				cy="23"
				r="10.2"
				fill="none"
				stroke="currentColor"
				className="text-[#2563eb] dark:text-[#60a5fa]"
				strokeWidth="1.2"
				strokeOpacity="0.48"
			/>
			<circle
				cx="59"
				cy="23"
				r="7.4"
				fill="currentColor"
				className="text-[#2054c8] dark:text-[#3b7ef6]"
			/>
			<circle cx="59" cy="23" r="7.4" fill={`url(#${shineId})`} />
			<circle
				cx="59"
				cy="23"
				r="7.4"
				fill="none"
				stroke="var(--card)"
				strokeWidth="1.3"
			/>
			<circle
				cx="64.3"
				cy="17.7"
				r="1.8"
				fill="currentColor"
				className="text-[#d97706] dark:text-[#f59e0b]"
				stroke="var(--sidebar)"
				strokeWidth="0.85"
			/>

			{/* Translucent frosted dashed ghost bubble */}
			<circle
				cx="87"
				cy="26"
				r="5"
				fill="var(--muted-foreground)"
				fillOpacity="0.14"
				stroke="var(--muted-foreground)"
				strokeWidth="1.05"
				strokeOpacity="0.72"
				strokeDasharray="2.2 1.8"
			/>
		</svg>
	);
}

function NodeStylePreviewBox({ style }: { style: GraphNodeStyle }) {
	return (
		<div
			className="relative h-[44px] w-full overflow-hidden rounded-[6px] border border-border/60 bg-sidebar"
			style={MINI_DOT_GRID_STYLE}
		>
			{style === "dual-ring" ? (
				<DualRingPreviewSvg />
			) : style === "year-bubble" ? (
				<YearBubblePreviewSvg />
			) : style === "compact-pill" ? (
				<CompactPillPreviewSvg />
			) : (
				<EditorialMonoPreviewSvg />
			)}
		</div>
	);
}

export function GraphNodeStylePicker({
	value,
	onChange,
}: GraphNodeStylePickerProps) {
	const { t } = useTranslation("app");

	return (
		<div className="space-y-1.5">
			<div className="font-semibold text-[11px] text-muted-foreground tracking-wide">
				{t("sidebarGraph.nodeStyle")}
			</div>
			<div
				role="radiogroup"
				aria-label={t("sidebarGraph.nodeStyle")}
				className="grid grid-cols-2 gap-1.5"
			>
				{STYLE_OPTIONS.map((option) => {
					const selected = option.value === value;
					return (
						// biome-ignore lint/a11y/useSemanticElements: visual preview style cards use role="radio" buttons inside role="radiogroup"
						<button
							key={option.value}
							type="button"
							role="radio"
							aria-checked={selected}
							onClick={() => onChange(option.value)}
							className={cn(
								"apple-press flex cursor-pointer flex-col gap-1 rounded-lg border p-1.5 text-left transition-[border-color,background-color,box-shadow,color] duration-(--motion-duration-fast) ease-(--motion-ease-out)",
								selected
									? "border-brand/70 bg-brand/[0.07] text-foreground ring-1 ring-brand/25"
									: "border-border/70 bg-muted/35 text-muted-foreground hover:border-border hover:bg-muted/60 hover:text-foreground",
							)}
						>
							<NodeStylePreviewBox style={option.value} />
							<span
								className={cn(
									"w-full truncate px-0.5 text-center font-medium text-[11px] leading-tight",
									selected ? "text-brand" : "text-foreground/85",
								)}
							>
								{t(option.labelKey)}
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}
