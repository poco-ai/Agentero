import type { ComponentProps, ReactNode } from "react";
import { settingsCardClassName } from "@/components/settings/settings-layout";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/core/utils";
import type { ProbeStatus } from "@/lib/ui/probe-status";

function semanticProbeDotClass(
	status: ProbeStatus,
	configured = false,
): string {
	switch (status) {
		case "ok":
			return "bg-success";
		case "fail":
			return "bg-destructive";
		case "probing":
			return "bg-warning animate-pulse";
		default:
			return configured ? "bg-muted-foreground/50" : "bg-muted-foreground/35";
	}
}

type ProbeDotProps = {
	status: ProbeStatus;
	configured?: boolean;
	label: string;
	title?: string;
} & Omit<ComponentProps<"span">, "role" | "aria-label" | "title">;

/**
 * Provider probe status dot. Remaining span props are forwarded: Radix
 * `TooltipTrigger asChild` clones its child with trigger handlers/ref, which
 * must land on the span.
 */
export function ProbeDot({
	status,
	configured,
	label,
	title,
	className,
	...props
}: ProbeDotProps) {
	return (
		<span
			{...props}
			role="status"
			aria-label={label}
			title={title}
			className={cn(
				"inline-block size-1.5 shrink-0 rounded-full",
				semanticProbeDotClass(status, configured),
				className,
			)}
		/>
	);
}

export function ProviderCard({ children }: { children: ReactNode }) {
	return (
		<div className={cn(settingsCardClassName, "px-3.5 py-3")}>{children}</div>
	);
}

export function ProviderCardHeader({
	left,
	right,
}: {
	left: ReactNode;
	right?: ReactNode;
}) {
	return (
		<div className="mb-2 flex items-center justify-between gap-2">
			<div className="flex min-w-0 items-center gap-1.5">{left}</div>
			{right}
		</div>
	);
}

export function ProviderFieldRow({
	label,
	htmlFor,
	labelId,
	align = "center",
	children,
}: {
	label: ReactNode;
	htmlFor?: string;
	labelId?: string;
	align?: "center" | "start";
	children: ReactNode;
}) {
	return (
		<div
			data-settings-row=""
			className={cn(
				"flex gap-2",
				align === "start" ? "items-start" : "items-center",
			)}
		>
			<Label
				id={labelId}
				data-settings-label=""
				htmlFor={htmlFor}
				className={cn(
					"w-24 shrink-0 font-normal text-muted-foreground text-xs leading-snug",
					align === "start" && "pt-1",
				)}
			>
				{label}
			</Label>
			{children}
		</div>
	);
}

export const PROVIDER_INPUT_CLASS =
	"h-8 min-w-0 flex-1 font-mono text-xs placeholder:text-muted-foreground/50";
