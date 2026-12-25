/**
 * Preview of the annotation text stored on a sent user message.
 * The quote is the send-time snapshot; its math is typeset, never re-read.
 */
import { ScanSearch, TextQuote } from "lucide-react";
import { useTranslation } from "react-i18next";
import { QuoteBody } from "@/components/shared/quote-body";
import {
	type AnnotationSnapshot,
	snapshotQuotesSourceText,
} from "@/lib/agent/annotation-snapshot";
import { formulaPassageText } from "@/lib/agent/formula-passage";

export function AnnotationSnapshotCards({
	snapshots,
}: {
	snapshots: readonly AnnotationSnapshot[];
}) {
	const { t } = useTranslation("agent");
	if (snapshots.length === 0) return null;
	return (
		<div className="flex w-full min-w-0 flex-col gap-1.5">
			{snapshots.map((snapshot) => {
				const Icon = snapshot.kind === "visual" ? ScanSearch : TextQuote;
				const quote =
					snapshot.quote ??
					(snapshot.passage && formulaPassageText(snapshot.passage));
				const bare =
					snapshot.kind === "visual" &&
					!quote &&
					!snapshot.comment &&
					!snapshot.source &&
					!snapshot.page;
				return (
					<article
						key={snapshot.n}
						data-annotation-snapshot={snapshot.n}
						className="apple-card-surface w-full px-3 py-2 text-sm"
					>
						<div className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
							<Icon className="size-3.5 shrink-0" aria-hidden />
							<span className="font-medium">
								{t("transcript.annotationLabel", { n: snapshot.n })}
							</span>
							{snapshot.page ? (
								<span>
									{"· "}
									{t("composer.visualAnnotationPage", {
										page: snapshot.page,
									})}
								</span>
							) : null}
						</div>
						{snapshot.source ? (
							<p
								className="mt-1 truncate text-muted-foreground text-xs"
								title={snapshot.source}
							>
								{snapshot.source}
							</p>
						) : null}
						{quote ? (
							<blockquote className="mt-1.5 max-h-48 overflow-y-auto border-border border-l-2 pl-2 text-foreground">
								<QuoteBody
									text={quote}
									source={snapshotQuotesSourceText(snapshot)}
								/>
							</blockquote>
						) : null}
						{snapshot.translation ? (
							<p className="mt-1.5 whitespace-pre-wrap break-words text-muted-foreground text-xs">
								<span className="font-medium">
									{t("transcript.annotationTranslation")}
								</span>
								{": "}
								{snapshot.translation}
							</p>
						) : null}
						{snapshot.comment ? (
							<p className="mt-1.5 whitespace-pre-wrap break-words text-foreground/90">
								{snapshot.comment}
							</p>
						) : null}
						{bare ? (
							<p className="mt-1 text-muted-foreground text-xs">
								{t("transcript.annotationVisual")}
							</p>
						) : null}
					</article>
				);
			})}
		</div>
	);
}
