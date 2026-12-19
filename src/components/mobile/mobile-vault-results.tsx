import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type {
	SearchHit_Serialize,
	VaultSearchResult_Serialize,
} from "@/generated/bindings";
import { bridgeRpc } from "@/lib/bridge/client";
import type { PaperMetadata } from "@/lib/paper/types";
import { notifyError } from "@/lib/platform/notify";
import { MobileSheet } from "./mobile-sheet";

export function MobileVaultResults({
	query,
	papers,
	onOpen,
}: {
	query: string;
	papers: PaperMetadata[];
	onOpen: (paper: PaperMetadata) => void;
}) {
	const { t } = useTranslation("mobile");
	const [result, setResult] = useState<VaultSearchResult_Serialize>();
	const [failed, setFailed] = useState(false);
	const [preview, setPreview] = useState<{
		hit: SearchHit_Serialize;
		text?: string;
		failed?: boolean;
	}>();
	useEffect(() => {
		if (failed) return;
		let active = true;
		const timer = window.setTimeout(() => {
			void bridgeRpc<VaultSearchResult_Serialize>("vault_search", {
				query,
				limit: 30,
			})
				.then((data) => {
					if (active) setResult(data);
				})
				.catch(() => {
					if (active) setFailed(true);
				});
		}, 500);
		return () => {
			active = false;
			window.clearTimeout(timer);
		};
	}, [query, failed]);
	const show = async (hit: SearchHit_Serialize) => {
		setPreview({ hit });
		try {
			const text = await bridgeRpc<string>("vault_read_text", {
				path: hit.path,
			});
			setPreview((prev) => (prev?.hit === hit ? { hit, text } : prev));
		} catch {
			setPreview((prev) => (prev?.hit === hit ? { hit, failed: true } : prev));
			notifyError(t("shelf.previewFailed"));
		}
	};
	const isTable = (hit: SearchHit_Serialize) =>
		hit.path.toLowerCase().endsWith(".table.json");
	const groups = [
		{
			title: t("libraryDesign.notes"),
			hits: result?.hits.filter((hit) => !isTable(hit)),
		},
		{ title: t("libraryDesign.tables"), hits: result?.hits.filter(isTable) },
	];
	return (
		<div className="space-y-2 px-4 py-2 md:px-6">
			{failed ? (
				<div className="flex flex-wrap items-center justify-between gap-2">
					<p role="alert">{t("shelf.searchFailed")}</p>
					<Button
						variant="secondary"
						className="min-h-11"
						onClick={() => setFailed(false)}
					>
						{t("readerExtra.retry")}
					</Button>
				</div>
			) : !result ? (
				<p role="status" className="text-muted-foreground text-sm">
					{t("shelf.searchVault")}…
				</p>
			) : (
				!result.hits.length && (
					<p className="text-muted-foreground text-sm">{t("shelf.noHits")}</p>
				)
			)}
			{groups.map(
				({ title, hits }) =>
					hits &&
					hits.length > 0 && (
						<section key={title}>
							<h3 className="py-2 font-semibold">
								{title} · {hits.length}
							</h3>
							<ul className="divide-y">
								{hits.map((hit) => {
									const paper =
										hit.paperPath &&
										papers.find((p) => p.path === hit.paperPath);
									return (
										<li key={hit.path} className="flex items-center gap-2">
											<button
												type="button"
												className="min-h-11 min-w-0 flex-1 py-3 text-left"
												onClick={() => void show(hit)}
											>
												<span className="block truncate font-medium">
													{hit.title || hit.path}
												</span>
												<span className="line-clamp-2 break-words text-muted-foreground text-sm">
													{hit.snippet}
												</span>
											</button>
											{paper && (
												<Button
													variant="ghost"
													className="min-h-11"
													onClick={() => onOpen(paper)}
												>
													{t("shelf.open")}
												</Button>
											)}
										</li>
									);
								})}
							</ul>
						</section>
					),
			)}
			{result?.truncated && (
				<p className="text-muted-foreground text-sm">{t("shelf.truncated")}</p>
			)}
			{preview && (
				<MobileSheet
					open
					fullScreen
					onOpenChange={(open) => {
						if (!open) setPreview(undefined);
					}}
					title={
						<span className="line-clamp-2">
							{preview.hit.title || preview.hit.path}
						</span>
					}
					description={
						<span className="break-all">
							{t("shelf.readOnly")} · {preview.hit.path}{" "}
							{preview.hit.line > 0 && ` · L${preview.hit.line}`}
						</span>
					}
				>
					{preview.failed ? (
						<Button variant="secondary" onClick={() => void show(preview.hit)}>
							{t("readerExtra.retry")}
						</Button>
					) : preview.text === undefined ? (
						<p role="status">…</p>
					) : (
						<PreviewText
							text={preview.text}
							query={query}
							line={preview.hit.line}
						/>
					)}
				</MobileSheet>
			)}
		</div>
	);
}

function PreviewText({
	text,
	line,
	query,
}: {
	text: string;
	line: number;
	query: string;
}) {
	const lines = text.split("\n");
	const index =
		line > 0 && line <= lines.length
			? line - 1
			: lines.findIndex((row) =>
					row.toLowerCase().includes(query.toLowerCase()),
				);
	return (
		<div className="min-w-0 select-text whitespace-pre-wrap break-words text-base leading-relaxed [overflow-wrap:anywhere]">
			{index < 0 ? (
				text
			) : (
				<>
					{index > 0 && `${lines.slice(0, index).join("\n")}\n`}
					<mark
						className="bg-amber-300/50 text-foreground"
						ref={(node) => {
							node?.scrollIntoView({ block: "center" });
						}}
					>
						{lines[index]}
					</mark>
					{index < lines.length - 1 && `\n${lines.slice(index + 1).join("\n")}`}
				</>
			)}
		</div>
	);
}
