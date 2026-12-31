/**
 * Citation URIs returned by the context tools. The same strings the agent is
 * asked to cite, opened through the existing paper jump.
 */
import { Files, FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	Trace,
	TraceCollapsible,
	TraceCollapsibleContent,
	TraceCollapsibleTrigger,
	TraceDescription,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@/components/ui/trace";
import { evidenceCitationLabel } from "@/lib/agent/citation-href";
import { openCitation } from "@/lib/workspace/actions";
import { openAgentSource } from "@/lib/workspace/agent/open-source";

function sourceLabel(source: string): string {
	const trimmed = evidenceCitationLabel(source) ?? source.trim();
	const hash = trimmed.lastIndexOf("#");
	const path = hash >= 0 ? trimmed.slice(0, hash) : trimmed;
	const fragment = hash >= 0 ? trimmed.slice(hash) : "";
	const name = path.split("/").filter(Boolean).pop() || path;
	return `${name}${fragment}`;
}

export function ContextSourceLinks({
	sources,
	promptOnly,
	onOpenSource = openCitation,
}: {
	sources: string[];
	promptOnly?: boolean;
	onOpenSource?: (source: string) => void;
}) {
	const { t } = useTranslation(["aiElements", "agent"]);
	const unique = [
		...new Set(sources.map((source) => source.trim()).filter(Boolean)),
	];
	if (!unique.length) return null;
	return (
		<Trace>
			<TraceCollapsible>
				<TraceCollapsibleTrigger>
					<TraceLine className="text-[13px]">
						<TraceIcon>
							<Files />
						</TraceIcon>
						<TraceTitle>
							{t("sources.count", { count: unique.length })}
						</TraceTitle>
						{promptOnly && (
							<TraceDescription
								className="shrink truncate text-muted-foreground text-xs"
								title={t("agent:promptOnlySources")}
							>
								{t("sources.attached")}
							</TraceDescription>
						)}
					</TraceLine>
				</TraceCollapsibleTrigger>
				<TraceCollapsibleContent>
					<Trace>
						{promptOnly && (
							<p className="text-xs">{t("agent:promptOnlySources")}</p>
						)}
						{unique.map((source) => (
							<Button
								key={source}
								type="button"
								variant="ghost"
								size="xs"
								className="h-auto max-w-full justify-start whitespace-normal py-1"
								title={evidenceCitationLabel(source) ?? source}
								aria-label={sourceLabel(source)}
								onClick={(event) =>
									openAgentSource(source, event, onOpenSource)
								}
							>
								<TraceLine>
									<TraceIcon>
										<FileText />
									</TraceIcon>
									<TraceTitle>{sourceLabel(source)}</TraceTitle>
								</TraceLine>
							</Button>
						))}
					</Trace>
				</TraceCollapsibleContent>
			</TraceCollapsible>
		</Trace>
	);
}
