import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

export function baseOptions(): BaseLayoutProps {
	return {
		nav: {
			title: (
				<span className="flex items-center gap-2">
					{/* biome-ignore lint/performance/noImgElement: the docs logo is a static SVG */}
					<img
						src="/assets/agentero-app-icon.svg"
						alt=""
						width={24}
						height={24}
					/>
					<span>Agentero</span>
				</span>
			),
		},
		githubUrl: "https://github.com/poco-ai/agentero",
		themeSwitch: {
			enabled: true,
		},
	};
}
