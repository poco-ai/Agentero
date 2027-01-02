import { ChevronLeft, Inbox, Laptop, LoaderCircle, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { bridgeRpc } from "@/lib/bridge/client";
import { getBridgePaper } from "@/lib/paper/catalog/bridge";
import { matchesCatalogPaper } from "@/lib/paper/paths";
import type { PaperMetadata } from "@/lib/paper/types";
import { notifyError } from "@/lib/platform/notify";
import {
	readJsonStorage,
	removeStorageKey,
	writeJsonStorage,
} from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import type { LibraryState } from "./hooks/use-mobile-papers";
import { emptyLibraryFilters, filterLibraryPapers } from "./library-filters";
import { MobileSheet } from "./mobile-sheet";

// The desktop limits the serialized identifier to 2048 UTF-8 bytes.
function checkedSource(text: string) {
	return new TextEncoder().encode(text).length <= 2048 ? text : null;
}

export function normalizeSource(value: string): string | null {
	const text = value.trim();
	if (!text || text.length > 2048 || /\s/.test(text)) return null;
	const doi = text.replace(/^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/)/i, "");
	if (/^10\.\d{4,9}\/[^:]+$/i.test(doi))
		return checkedSource(doi.toLowerCase());
	const id = text
		.replace(/^(?:arxiv:|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)/i, "")
		.replace(/\.pdf$/i, "");
	if (/^\d{4}\.\d{4,5}(?:v\d+)?$/.test(id)) return id;
	try {
		const url = new URL(text);
		if (
			!["http:", "https:"].includes(url.protocol) ||
			url.username ||
			url.password
		)
			return null;
		// Fragments can identify a PDF page or a section of a research note.
		return checkedSource(url.href);
	} catch {
		return null;
	}
}

type Draft = { text: string; reason: string };
type Result = { id?: string; path?: string; title?: string };
type Item = Draft &
	Result & {
		state:
			| "waiting"
			| "sending"
			| "failed"
			| "saved"
			| "duplicate"
			| "bookmark";
	};
const blank = { text: "", reason: "" };
const hasDraft = (draft: Draft) => !!(draft.text.trim() || draft.reason.trim());
function read<T extends Draft>(key: string) {
	const records = readJsonStorage<T[]>(key, []);
	return Array.isArray(records)
		? records.filter(
				(item) =>
					typeof item?.text === "string" && typeof item.reason === "string",
			)
		: [];
}
function readQueue(key: string): Item[] {
	return read<Item>(key).map((item) =>
		item.state === "sending" ? { ...item, state: "failed" } : item,
	);
}

export function MobileInbox({
	scope,
	connected,
	canWrite,
	target,
	libraryState,
	open,
	onOpenChange,
	share,
	onConsumed,
}: {
	scope: string;
	connected: boolean;
	canWrite: boolean;
	target: string;
	libraryState: LibraryState;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	share: string | null;
	onConsumed: () => void;
}) {
	const { t } = useTranslation("mobile");
	const key = `${STORAGE_KEYS.mobileInboxPrefix}${scope}`;
	const draftsKey = `${STORAGE_KEYS.mobileInboxDraftsPrefix}${scope}`;
	const [drafts, setDrafts] = useState(() => read<Draft>(draftsKey));
	const [draft = blank, ...others] = drafts;
	const [invalid, setInvalid] = useState(false);
	const [lookup, setLookup] = useState<string>();
	const [opening, setOpening] = useState<string>();
	const [items, setItems] = useState(() => readQueue(key));
	const current = useRef(items);
	const active = useRef(false);
	const duplicateRow = useRef<HTMLLIElement>(null);
	const pending = useRef<Item | null>(null);
	const canSend = connected && canWrite;
	const source = normalizeSource(draft.text);
	const duplicate = items.find((item) => item.text === source);
	const waiting = items.filter(
		(item) => item.state === "waiting" || item.state === "sending",
	);
	const failed = items.filter((item) => item.state === "failed");
	const sending = waiting.some((item) => item.state === "sending");
	const groups = [
		{
			title: t("libraryDesign.pending"),
			rows: waiting,
		},
		{ title: t("libraryDesign.review"), rows: failed },
		{
			title: t("libraryDesign.completed"),
			rows: items.filter((item) =>
				["saved", "bookmark", "duplicate"].includes(item.state),
			),
		},
	];
	useEffect(() => {
		active.current = true;
		return () => {
			active.current = false;
			pending.current = null;
		};
	}, []);
	useEffect(() => {
		if (!share) return;
		// The old source and reason move together. A share never inherits either field.
		setDrafts((previous) => [
			{ text: share, reason: "" },
			...previous.filter((d) => hasDraft(d) && (d.text !== share || d.reason)),
		]);
		setInvalid(false);
		setLookup(undefined);
		pending.current = null;
		setOpening(undefined);
		onOpenChange(true);
		onConsumed();
	}, [share, onConsumed, onOpenChange]);
	useEffect(() => {
		if (!drafts.some(hasDraft)) removeStorageKey(draftsKey);
		else if (!writeJsonStorage(draftsKey, drafts))
			notifyError(t("inbox.storage"));
	}, [draftsKey, drafts, t]);
	function close() {
		pending.current = null;
		setOpening(undefined);
		setLookup(undefined);
		setInvalid(false);
		onOpenChange(false);
	}
	function persist(next: Item[]) {
		if (!writeJsonStorage(key, next)) {
			notifyError(t("inbox.storage"));
			return false;
		}
		current.current = next;
		setItems(next);
		return true;
	}
	function update(item: Item, patch: Partial<Item>) {
		return persist(
			current.current.map((x) =>
				x.text === item.text ? { ...x, ...patch } : x,
			),
		);
	}
	async function send(item: Item) {
		if (
			!canSend ||
			current.current.some((x) => x.state === "sending") ||
			!update(item, { state: "sending" })
		)
			return;
		try {
			const { title, id, path, status } = await bridgeRpc<
				Result & { status: string }
			>("mobile_import", { text: item.text, reason: item.reason });
			if (!active.current) return;
			const result = status.toLowerCase();
			if (
				![
					"bookmark",
					"created",
					"imported",
					"saved",
					"deduped",
					"skipped",
				].includes(result)
			)
				throw new Error();
			const state =
				result === "bookmark"
					? "bookmark"
					: result === "deduped" || result === "skipped"
						? "duplicate"
						: "saved";
			if (!update(item, { title, id, path, state })) throw new Error();
			if (state !== "bookmark") void libraryState.refresh();
		} catch {
			if (!active.current) return;
			if (!update(item, { state: "failed" })) {
				// A full device may retain "sending" on disk. Never block the queue in memory.
				current.current = current.current.map((x) =>
					x.text === item.text ? { ...item, state: "failed" } : x,
				);
				setItems(current.current);
			}
			notifyError(t("inbox.failed"));
		}
	}
	function add() {
		if (!source) {
			setInvalid(true);
			return;
		}
		if (duplicate) {
			duplicateRow.current?.scrollIntoView({ block: "center" });
			duplicateRow.current?.focus({ preventScroll: true });
			return;
		}
		const next: Item = {
			text: source,
			reason: draft.reason.trim(),
			state: "waiting",
		};
		if (!persist([next, ...current.current])) return;
		// Leave a fresh form after saving. Prior drafts require an explicit selection.
		setDrafts(others.length ? [blank, ...others] : []);
		setInvalid(false);
		if (canSend) void send(next);
	}
	function openPaper(paper: PaperMetadata) {
		close();
		libraryState.showDetails(paper);
	}
	async function find(item: Item) {
		if (!item.id && !item.path) {
			setLookup(item.title || item.text);
			void libraryState.refresh();
			return;
		}
		const matches = (paper: PaperMetadata) => matchesCatalogPaper(paper, item);
		const cached =
			libraryState.papers.find(matches) ??
			libraryState.pins.find((pin) => matches(pin.paper))?.paper;
		if (cached) {
			openPaper(cached);
			return;
		}
		pending.current = item;
		setOpening(item.text);
		try {
			if (!connected || !item.path) throw new Error();
			const paper = await getBridgePaper(item.path);
			if (!matches(paper)) throw new Error();
			if (pending.current === item) openPaper(paper);
		} catch {
			if (pending.current === item) notifyError(t("libraryDesign.unavailable"));
		} finally {
			if (pending.current === item) {
				setOpening(undefined);
				pending.current = null;
			}
		}
	}
	const count = waiting.length + failed.length - Number(sending);
	return (
		<>
			<button
				className="mobile-tab"
				type="button"
				aria-label={t("inbox.title")}
				aria-haspopup="dialog"
				onClick={() => onOpenChange(true)}
			>
				<Inbox className="size-5" />
				<span>{t("inbox.title")}</span>
				{count > 0 && (
					<span className="absolute top-0 right-1 rounded-full bg-primary px-1.5 text-primary-foreground text-xs">
						{count}
					</span>
				)}
			</button>
			<MobileSheet
				open={open}
				onOpenChange={(value) => (value ? onOpenChange(true) : close())}
				onBack={() => {
					if (lookup) {
						setLookup(undefined);
						return false;
					}
					close();
				}}
				title={t(lookup ? "libraryDesign.searchAll" : "inbox.title")}
				description={
					target && (
						<span className="flex items-start gap-2 [overflow-wrap:anywhere]">
							<Laptop className="mt-0.5 size-4 shrink-0" aria-hidden />
							{target}
						</span>
					)
				}
			>
				{lookup ? (
					<div className="min-w-0">
						<Button
							className="min-h-11"
							variant="ghost"
							onClick={() => setLookup(undefined)}
						>
							<ChevronLeft />
							{t("inbox.title")}
						</Button>
						<p className="break-words py-2 text-muted-foreground">{lookup}</p>
						<LegacyMatches
							query={lookup}
							libraryState={libraryState}
							onOpen={openPaper}
						/>
					</div>
				) : (
					<>
						<form
							className="grid min-w-0 gap-3"
							onSubmit={(event) => {
								event.preventDefault();
								add();
							}}
						>
							<label
								htmlFor="mobile-source"
								className="grid min-w-0 gap-1.5 font-medium"
							>
								{t("inbox.source")}
								<Input
									id="mobile-source"
									aria-invalid={invalid}
									aria-describedby={invalid ? "mobile-inbox-error" : undefined}
									value={draft.text}
									placeholder="10.1234/…   ·   2412.12345   ·   https://…"
									autoCapitalize="off"
									autoCorrect="off"
									inputMode="url"
									maxLength={2048}
									className="h-12 rounded-xl font-normal text-base"
									onChange={(e) => {
										setInvalid(false);
										setDrafts([{ ...draft, text: e.target.value }, ...others]);
									}}
								/>
							</label>
							{invalid && (
								<p
									id="mobile-inbox-error"
									role="alert"
									className="text-destructive"
								>
									{t("inbox.invalid")}
								</p>
							)}
							{source && (
								<p className="break-all rounded-xl bg-muted/70 px-3 py-2 text-muted-foreground">
									{source.startsWith("http")
										? t("libraryDesign.link")
										: source.startsWith("10.")
											? "DOI"
											: "arXiv"}{" "}
									· {source}
								</p>
							)}
							<label
								htmlFor="mobile-reason"
								className="grid min-w-0 gap-1.5 font-medium"
							>
								{t("inbox.reason")}
								<Input
									id="mobile-reason"
									value={draft.reason}
									maxLength={500}
									className="h-11 rounded-xl font-normal text-base"
									onChange={(e) =>
										setDrafts([{ ...draft, reason: e.target.value }, ...others])
									}
								/>
							</label>
							{!canSend && (
								<p className="text-muted-foreground">
									{t(
										connected
											? "libraryDesign.readOnly"
											: "libraryDesign.offline",
									)}
								</p>
							)}
							<Button
								className="h-auto min-h-12 whitespace-normal rounded-xl text-base"
								type="submit"
								disabled={!draft.text.trim() || (!duplicate && sending)}
							>
								{duplicate
									? t("libraryDesign.viewRecord", {
											state: t(`inbox.${duplicate.state}`),
										})
									: t(canSend ? "inbox.submit" : "inbox.queue")}
							</Button>
						</form>
						{others.length > 0 && (
							<div className="min-w-0">
								<h3 className="font-medium text-muted-foreground">
									{t("readerExtra.draft")}
								</h3>
								{others.map((other) => (
									<button
										type="button"
										key={JSON.stringify(other)}
										className="block min-h-11 w-full truncate text-left"
										onClick={() => {
											setDrafts([
												other,
												...drafts.filter((d) => d !== other && hasDraft(d)),
											]);
											setInvalid(false);
										}}
									>
										{other.text || other.reason}
									</button>
								))}
							</div>
						)}
						{groups.map(
							({ title, rows }) =>
								rows.length > 0 && (
									<section key={title} className="min-w-0">
										<h3 className="font-semibold text-base">{title}</h3>
										<ul className="divide-y">
											{rows.map((item) => (
												<li
													key={item.text}
													ref={duplicate === item ? duplicateRow : undefined}
													tabIndex={-1}
													className="min-w-0 space-y-1.5 py-3 focus:bg-muted"
												>
													<p className="break-words font-medium text-base [overflow-wrap:anywhere]">
														{item.title || item.text}
													</p>
													{item.reason && (
														<p className="break-words text-muted-foreground">
															{item.reason}
														</p>
													)}
													<RecordActions
														item={item}
														canSend={canSend && !sending}
														opening={opening}
														onSend={() => void send(item)}
														onFind={() => void find(item)}
														onRemove={() =>
															persist(
																current.current.filter(
																	(x) => x.text !== item.text,
																),
															)
														}
													/>
												</li>
											))}
										</ul>
									</section>
								),
						)}
					</>
				)}
			</MobileSheet>
		</>
	);
}

function RecordActions({
	item,
	canSend,
	opening,
	onSend,
	onFind,
	onRemove,
}: {
	item: Item;
	canSend: boolean;
	opening?: string;
	onSend: () => void;
	onFind: () => void;
	onRemove: () => void;
}) {
	const { t } = useTranslation("mobile");
	const [confirmation, setConfirmation] = useState<"remove" | "retry">();
	const { state } = item;
	const retry = confirmation === "retry";
	const review = state === "failed";
	const status = (
		<span className="mr-auto text-muted-foreground" role="status">
			{t(`inbox.${state}`)}
		</span>
	);
	if (confirmation)
		return (
			<div className="space-y-2 rounded-xl bg-muted p-3">
				<p>
					{t(
						retry
							? "libraryDesign.checkFirst"
							: state === "waiting"
								? "libraryDesign.removeLocal"
								: "inbox.remove",
					)}
				</p>
				<div className="flex flex-wrap justify-end gap-2">
					<Button variant="ghost" onClick={() => setConfirmation(undefined)}>
						{t("connect.cancel")}
					</Button>
					<Button
						variant={retry ? "default" : "destructive"}
						disabled={retry && !canSend}
						onClick={() => {
							setConfirmation(undefined);
							if (retry) onSend();
							else onRemove();
						}}
					>
						{t(retry ? "libraryDesign.resend" : "inbox.delete")}
					</Button>
				</div>
			</div>
		);
	return (
		<div className="flex flex-wrap items-center gap-1">
			{status}
			{state === "sending" && (
				<LoaderCircle className="size-4 motion-safe:animate-spin" />
			)}
			{(state === "waiting" || review) && (
				<Button
					variant="secondary"
					disabled={!canSend}
					onClick={review ? () => setConfirmation("retry") : onSend}
				>
					{t(review ? "libraryDesign.review" : "inbox.send")}
				</Button>
			)}
			{(state === "saved" || state === "duplicate") && (
				<Button variant="secondary" disabled={!!opening} onClick={onFind}>
					{opening === item.text && (
						<LoaderCircle className="motion-safe:animate-spin" />
					)}
					{t(item.id || item.path ? "shelf.open" : "libraryDesign.searchAll")}
				</Button>
			)}
			{state !== "sending" && (
				<Button
					variant="ghost"
					size="icon"
					className="text-muted-foreground"
					aria-label={t("inbox.remove")}
					disabled={!!opening}
					onClick={() => setConfirmation("remove")}
				>
					<Trash2 className="size-4" />
				</Button>
			)}
		</div>
	);
}

// Legacy hosts only returned a title. Let the reader pick from the entire
// catalog without mutating the shelf, its filters or its scroll position.
function LegacyMatches({
	query,
	libraryState,
	onOpen,
}: {
	query: string;
	libraryState: LibraryState;
	onOpen: (paper: PaperMetadata) => void;
}) {
	const { t } = useTranslation("mobile");
	const rows = filterLibraryPapers(
		libraryState.papers,
		query,
		emptyLibraryFilters,
	);
	return (
		<div className="divide-y">
			{rows.length === 0 && (
				<p role="status">
					{t(
						libraryState.loading
							? "library.loading"
							: libraryState.failed
								? "shelf.failed"
								: "library.noMatches",
					)}
				</p>
			)}
			{rows.map((paper) => (
				<button
					key={paper.path || paper.id}
					type="button"
					className="block min-h-11 w-full break-words py-3 text-left"
					onClick={() => onOpen(paper)}
				>
					<PaperTitle text={paper.title} className="font-medium text-base" />
					<span className="block text-muted-foreground">
						{[paper.authors[0], paper.year, paper.doi || paper.path]
							.filter(Boolean)
							.join(" · ")}
					</span>
				</button>
			))}
		</div>
	);
}
