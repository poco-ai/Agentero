import { Download, LoaderCircle, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

export function AgentNodeNotice({
	nodeMissing,
	npmMissing,
	nodeUnusable,
	npmUnusable,
	installing,
	onInstall,
}: {
	nodeMissing: boolean;
	npmMissing: boolean;
	nodeUnusable: boolean;
	npmUnusable: boolean;
	installing: boolean;
	onInstall: () => void;
}) {
	const { t } = useTranslation("settings");
	const missing = nodeMissing || npmMissing;
	if (!missing && !nodeUnusable && !npmUnusable) return null;
	const title = nodeMissing
		? t("agent.nodeNotice.title")
		: npmMissing
			? t("agent.nodeNotice.npmTitle")
			: nodeUnusable
				? t("agent.nodeNotice.unusableTitle")
				: t("agent.nodeNotice.npmUnusableTitle");
	return (
		<div className="mb-3 flex flex-wrap items-start gap-x-3 gap-y-2 rounded-lg border border-warning-border bg-warning-surface px-3.5 py-2.5">
			<TriangleAlert
				className="mt-0.5 size-3.5 shrink-0 text-warning-ink"
				aria-hidden
			/>
			<div className="min-w-0 flex-1">
				<p className="font-medium text-sm leading-snug">{title}</p>
				<p className="mt-0.5 text-muted-foreground text-xs leading-relaxed">
					{missing
						? t("agent.nodeNotice.description")
						: t("agent.nodeNotice.unusableDescription")}
				</p>
			</div>
			<div className="flex shrink-0 flex-wrap items-center gap-1.5 self-center">
				{missing ? (
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="h-7 gap-1 px-2 text-xs"
						disabled={installing}
						onClick={onInstall}
					>
						{installing ? (
							<LoaderCircle className="size-3 animate-spin" aria-hidden />
						) : (
							<Download className="size-3" aria-hidden />
						)}
						{installing
							? t("doctor.host.install.installing")
							: t("doctor.host.install.button")}
					</Button>
				) : null}
			</div>
		</div>
	);
}
