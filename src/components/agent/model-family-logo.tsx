import type { ReactNode } from "react";
import {
	SiClaude,
	SiDeepseek,
	SiGooglegemini,
	SiMeta,
	SiMistralai,
	SiPerplexity,
	SiQwen,
	SiXiaomi,
} from "react-icons/si";
import {
	GrokMark,
	KimiMark,
	MiniMaxMark,
	OpenAiMark,
	StepCodeMark,
	ZcodeMark,
} from "@/components/agent/agent-logo";
import type { ModelFamily } from "@/lib/agent/model-family";
import { cn } from "@/lib/core/utils";

/** Compact brand mark for a model family; returns null when unrecognized. */
export function ModelFamilyLogo({
	family,
	className,
}: {
	family: ModelFamily;
	className?: string;
}) {
	if (family === "unknown") return null;
	const iconClass = cn("size-3.5 shrink-0", className);
	// Isolate from DropdownMenuItem's `focus:**:text-accent-foreground` (matches AgentLogo).
	let icon: ReactNode;
	switch (family) {
		case "claude":
			icon = <SiClaude className={cn(iconClass, "!text-[#D97757]")} />;
			break;
		case "openai":
			icon = <OpenAiMark className={cn(iconClass, "!text-foreground")} />;
			break;
		case "gemini":
			icon = <SiGooglegemini className={cn(iconClass, "!text-[#4285F4]")} />;
			break;
		case "deepseek":
			icon = <SiDeepseek className={cn(iconClass, "!text-[#4D6BFE]")} />;
			break;
		case "qwen":
			icon = <SiQwen className={cn(iconClass, "!text-[#615CED]")} />;
			break;
		case "kimi":
			icon = <KimiMark className={iconClass} />;
			break;
		case "glm":
			icon = <ZcodeMark className={iconClass} />;
			break;
		case "minimax":
			icon = <MiniMaxMark className={iconClass} />;
			break;
		case "grok":
			icon = <GrokMark className={cn(iconClass, "!text-foreground")} />;
			break;
		case "llama":
			icon = <SiMeta className={cn(iconClass, "!text-foreground")} />;
			break;
		case "mistral":
			icon = <SiMistralai className={cn(iconClass, "!text-[#FA520F]")} />;
			break;
		case "mimo":
			icon = <SiXiaomi className={cn(iconClass, "!text-[#FF6900]")} />;
			break;
		case "step":
			icon = <StepCodeMark className={iconClass} />;
			break;
		case "perplexity":
			icon = <SiPerplexity className={cn(iconClass, "!text-[#20808D]")} />;
			break;
	}
	return (
		<span
			className="inline-flex shrink-0 items-center justify-center [&_svg_*]:!text-inherit"
			aria-hidden
		>
			{icon}
		</span>
	);
}
