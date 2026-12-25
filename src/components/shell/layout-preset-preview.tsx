import { useId } from "react";
import type { LayoutPresetMode } from "@/lib/shell/layout-presets";

export type LayoutPresetCardId = LayoutPresetMode | "immersive";

function WindowFrame({
	clipId,
	children,
}: {
	clipId: string;
	children: React.ReactNode;
}) {
	return (
		<>
			<defs>
				<clipPath id={clipId}>
					<rect x="5" y="4" width="98" height="48" rx="4" />
				</clipPath>
			</defs>
			{/* Window shell */}
			<rect
				x="5"
				y="4"
				width="98"
				height="48"
				rx="4"
				fill="var(--card)"
				stroke="var(--border)"
				strokeWidth="1"
			/>
			<g clipPath={`url(#${clipId})`}>
				{/* Title-bar strip */}
				<rect x="5" y="4" width="98" height="8" fill="var(--sidebar)" />
				<line
					x1="5"
					y1="12"
					x2="103"
					y2="12"
					stroke="var(--border)"
					strokeWidth="0.75"
				/>
				<circle
					cx="9.5"
					cy="8"
					r="1.05"
					fill="var(--foreground)"
					fillOpacity="0.24"
				/>
				<circle
					cx="13"
					cy="8"
					r="1.05"
					fill="var(--foreground)"
					fillOpacity="0.24"
				/>
				<circle
					cx="16.5"
					cy="8"
					r="1.05"
					fill="var(--foreground)"
					fillOpacity="0.24"
				/>
				{children}
			</g>
		</>
	);
}

function LeftFileRail() {
	return (
		<>
			<rect x="5" y="12" width="19" height="40" fill="var(--sidebar)" />
			<line
				x1="24"
				y1="12"
				x2="24"
				y2="52"
				stroke="var(--border)"
				strokeWidth="0.75"
			/>
			<rect
				x="8.5"
				y="17"
				width="11"
				height="1.8"
				rx="0.9"
				fill="var(--foreground)"
				fillOpacity="0.24"
			/>
			<rect
				x="8.5"
				y="22"
				width="9"
				height="1.8"
				rx="0.9"
				fill="var(--foreground)"
				fillOpacity="0.16"
			/>
			<rect
				x="8.5"
				y="27"
				width="12"
				height="1.8"
				rx="0.9"
				fill="var(--foreground)"
				fillOpacity="0.16"
			/>
			<rect
				x="8.5"
				y="32"
				width="8"
				height="1.8"
				rx="0.9"
				fill="var(--foreground)"
				fillOpacity="0.14"
			/>
		</>
	);
}

function AgentPreviewSvg({ active }: { active: boolean }) {
	const clipId = useId();
	return (
		<svg
			viewBox="0 0 108 56"
			className="block h-full w-full"
			aria-hidden="true"
		>
			<WindowFrame clipId={clipId}>
				<LeftFileRail />

				{/* Main document pane */}
				<rect
					x="29"
					y="17"
					width="21"
					height="2.4"
					rx="1.2"
					fill="var(--foreground)"
					fillOpacity="0.26"
				/>
				<rect
					x="29"
					y="23"
					width="35"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.14"
				/>
				<rect
					x="29"
					y="27.5"
					width="31"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.14"
				/>
				<rect
					x="29"
					y="32"
					width="34"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.14"
				/>
				<rect
					x="29"
					y="36.5"
					width="24"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.12"
				/>

				{/* Highlighted right Agent rail (~1/3 width) */}
				<rect x="70" y="12" width="33" height="40" fill="var(--sidebar)" />
				<rect
					x="70"
					y="12"
					width="33"
					height="40"
					fill="var(--brand)"
					fillOpacity={active ? 0.16 : 0.1}
				/>
				<line
					x1="70"
					y1="12"
					x2="70"
					y2="52"
					stroke="var(--brand)"
					strokeOpacity={active ? 0.65 : 0.42}
					strokeWidth="0.9"
				/>
				{/* Chat messages + composer bar */}
				<rect
					x="83"
					y="16.5"
					width="16"
					height="4.2"
					rx="2"
					fill="var(--brand)"
					fillOpacity={active ? 0.45 : 0.32}
				/>
				<rect
					x="74"
					y="23.5"
					width="22"
					height="1.8"
					rx="0.9"
					fill="var(--brand)"
					fillOpacity={active ? 0.65 : 0.48}
				/>
				<rect
					x="74"
					y="27.2"
					width="17"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.22"
				/>
				<rect
					x="74"
					y="41.5"
					width="25"
					height="6.5"
					rx="2"
					fill="var(--card)"
					stroke="var(--brand)"
					strokeOpacity={active ? 0.55 : 0.38}
					strokeWidth="0.75"
				/>
				<circle
					cx="95.8"
					cy="44.75"
					r="1.35"
					fill="var(--brand)"
					fillOpacity={active ? 0.85 : 0.65}
				/>
			</WindowFrame>
		</svg>
	);
}

function NotesPreviewSvg({ active }: { active: boolean }) {
	const clipId = useId();
	return (
		<svg
			viewBox="0 0 108 56"
			className="block h-full w-full"
			aria-hidden="true"
		>
			<WindowFrame clipId={clipId}>
				<LeftFileRail />

				{/* Left PDF pane */}
				<rect
					x="24"
					y="12"
					width="39.5"
					height="40"
					fill="var(--muted)"
					fillOpacity="0.35"
				/>
				<rect
					x="28"
					y="15.5"
					width="31.5"
					height="33"
					rx="1.8"
					fill="var(--card)"
					stroke="var(--border)"
					strokeWidth="0.75"
				/>
				<rect
					x="31.5"
					y="19"
					width="24.5"
					height="7.5"
					rx="1"
					fill="var(--muted)"
				/>
				<rect
					x="31.5"
					y="29.5"
					width="24"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.18"
				/>
				<rect
					x="31.5"
					y="33.5"
					width="21"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.15"
				/>
				<rect
					x="31.5"
					y="37.5"
					width="17"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.15"
				/>

				{/* Highlighted right Notes pane (right rail collapsed) */}
				<rect
					x="63.5"
					y="12"
					width="39.5"
					height="40"
					fill="var(--brand)"
					fillOpacity={active ? 0.14 : 0.09}
				/>
				<line
					x1="63.5"
					y1="12"
					x2="63.5"
					y2="52"
					stroke="var(--brand)"
					strokeOpacity={active ? 0.65 : 0.4}
					strokeWidth="0.9"
				/>
				<rect
					x="68"
					y="17.5"
					width="19"
					height="2.4"
					rx="1.2"
					fill="var(--brand)"
					fillOpacity={active ? 0.72 : 0.52}
				/>
				<circle
					cx="69.2"
					cy="24.4"
					r="1"
					fill="var(--brand)"
					fillOpacity="0.68"
				/>
				<rect
					x="72"
					y="23.5"
					width="25"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.24"
				/>
				<circle
					cx="69.2"
					cy="28.9"
					r="1"
					fill="var(--brand)"
					fillOpacity="0.68"
				/>
				<rect
					x="72"
					y="28"
					width="21"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.2"
				/>
				<circle
					cx="69.2"
					cy="33.4"
					r="1"
					fill="var(--brand)"
					fillOpacity="0.68"
				/>
				<rect
					x="72"
					y="32.5"
					width="24"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.2"
				/>
				<rect
					x="68"
					y="37.5"
					width="18"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.16"
				/>
			</WindowFrame>
		</svg>
	);
}

function ReadingPreviewSvg({ active }: { active: boolean }) {
	const clipId = useId();
	return (
		<svg
			viewBox="0 0 108 56"
			className="block h-full w-full"
			aria-hidden="true"
		>
			<WindowFrame clipId={clipId}>
				{/* Maximized reading canvas (both side rails collapsed) */}
				<rect
					x="5"
					y="12"
					width="98"
					height="40"
					fill="var(--muted)"
					fillOpacity="0.45"
				/>
				<rect
					x="20"
					y="15"
					width="68"
					height="34.5"
					rx="2"
					fill="var(--card)"
					stroke="var(--brand)"
					strokeOpacity={active ? 0.55 : 0.25}
					strokeWidth="0.85"
				/>
				<rect
					x="27"
					y="19.5"
					width="35"
					height="2.5"
					rx="1.25"
					fill="var(--foreground)"
					fillOpacity="0.3"
				/>
				<rect
					x="27"
					y="24"
					width="22"
					height="1.8"
					rx="0.9"
					fill="var(--brand)"
					fillOpacity={active ? 0.65 : 0.45}
				/>
				<rect
					x="27"
					y="29"
					width="54"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.18"
				/>
				<rect
					x="27"
					y="33"
					width="25"
					height="1.8"
					rx="0.9"
					fill="var(--brand)"
					fillOpacity={active ? 0.5 : 0.32}
				/>
				<rect
					x="54"
					y="33"
					width="27"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.18"
				/>
				<rect
					x="27"
					y="37"
					width="49"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.16"
				/>
				<rect
					x="27"
					y="41"
					width="38"
					height="1.8"
					rx="0.9"
					fill="var(--foreground)"
					fillOpacity="0.14"
				/>
			</WindowFrame>
		</svg>
	);
}

function ImmersivePreviewSvg({ active }: { active: boolean }) {
	const bracketOpacity = active ? 0.85 : 0.55;
	return (
		<svg
			viewBox="0 0 108 56"
			className="block h-full w-full"
			aria-hidden="true"
		>
			{/* Borderless fullscreen backdrop */}
			<rect
				x="0"
				y="0"
				width="108"
				height="56"
				fill="var(--muted)"
				fillOpacity="0.48"
			/>
			{/* Full-height reading sheet without window chrome */}
			<rect
				x="20"
				y="4"
				width="68"
				height="48"
				rx="2.2"
				fill="var(--card)"
				stroke="var(--border)"
				strokeWidth="0.8"
			/>
			<rect
				x="27"
				y="11"
				width="38"
				height="2.6"
				rx="1.3"
				fill="var(--foreground)"
				fillOpacity="0.32"
			/>
			<rect
				x="27"
				y="16"
				width="21"
				height="1.8"
				rx="0.9"
				fill="var(--brand)"
				fillOpacity={active ? 0.72 : 0.48}
			/>
			<rect
				x="27"
				y="21.5"
				width="54"
				height="1.8"
				rx="0.9"
				fill="var(--foreground)"
				fillOpacity="0.18"
			/>
			<rect
				x="27"
				y="25.8"
				width="54"
				height="1.8"
				rx="0.9"
				fill="var(--foreground)"
				fillOpacity="0.18"
			/>
			<rect
				x="27"
				y="30.1"
				width="46"
				height="1.8"
				rx="0.9"
				fill="var(--foreground)"
				fillOpacity="0.16"
			/>
			<rect
				x="27"
				y="34.4"
				width="52"
				height="1.8"
				rx="0.9"
				fill="var(--foreground)"
				fillOpacity="0.16"
			/>
			<rect
				x="27"
				y="38.7"
				width="39"
				height="1.8"
				rx="0.9"
				fill="var(--foreground)"
				fillOpacity="0.14"
			/>

			{/* Corner fullscreen brackets */}
			<path
				d="M 6.5 12.5 L 6.5 6.5 L 12.5 6.5"
				fill="none"
				stroke="var(--brand)"
				strokeOpacity={bracketOpacity}
				strokeWidth="1.35"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
			<path
				d="M 95.5 6.5 L 101.5 6.5 L 101.5 12.5"
				fill="none"
				stroke="var(--brand)"
				strokeOpacity={bracketOpacity}
				strokeWidth="1.35"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
			<path
				d="M 6.5 43.5 L 6.5 49.5 L 12.5 49.5"
				fill="none"
				stroke="var(--brand)"
				strokeOpacity={bracketOpacity}
				strokeWidth="1.35"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
			<path
				d="M 95.5 49.5 L 101.5 49.5 L 101.5 43.5"
				fill="none"
				stroke="var(--brand)"
				strokeOpacity={bracketOpacity}
				strokeWidth="1.35"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function LayoutPresetPreview({
	preset,
	active = false,
}: {
	preset: LayoutPresetCardId;
	active?: boolean;
}) {
	return (
		<div className="relative h-14 w-full overflow-hidden rounded-(--radius-item) border border-(--hairline) bg-sidebar">
			{preset === "agent" ? (
				<AgentPreviewSvg active={active} />
			) : preset === "notes" ? (
				<NotesPreviewSvg active={active} />
			) : preset === "reading" ? (
				<ReadingPreviewSvg active={active} />
			) : (
				<ImmersivePreviewSvg active={active} />
			)}
		</div>
	);
}
