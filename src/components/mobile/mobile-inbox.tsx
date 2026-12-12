import { Inbox, LoaderCircle, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { bridgeRpc } from "@/lib/bridge/client";

export function normalizeSource(value: string): string | null {
	const text = value.trim();
	if (!text || text.length > 2048 || /\s/.test(text)) return null;
	const doi = text.replace(/^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/)/i, "");
	if (/^10\.\d{4,9}\/[^:]+$/i.test(doi)) return doi.toLowerCase();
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
		url.hash = "";
		return url.href;
	} catch {
		return null;
	}
}

type Item = {
	text: string;
	reason: string;
	state: "waiting" | "sending" | "failed" | "saved" | "duplicate" | "bookmark";
	title?: string;
};
function read(key: string): Item[] {
	const items: Item[] = JSON.parse(localStorage.getItem(key) ?? "[]");
	return items.map((item) =>
		item.state === "sending" ? { ...item, state: "failed" } : item,
	);
}
export function MobileInbox({
	scope,
	connected,
	refresh,
	onFind,
	share,
	onConsumed,
}: {
	scope: string;
	connected: boolean;
	refresh: () => Promise<void>;
	onFind: (title: string) => void;
	share: string | null;
	onConsumed: () => void;
}) {
	const { t } = useTranslation("mobile");
	const key = `mobile-inbox:${scope}`;
	const [open, setOpen] = useState(false);
	const [removal, setRemoval] = useState<string | null>(null);
	const [source, setSource] = useState("");
	const [reason, setReason] = useState("");
	const [error, setError] = useState("");
	const [items, setItems] = useState<Item[]>(() => {
		try {
			return read(key);
		} catch {
			return [];
		}
	});
	const current = useRef(items);
	const running = useRef(false);
	const active = useRef(false);
	useEffect(() => {
		active.current = true;
		return () => {
			active.current = false;
		};
	}, []);
	useEffect(() => {
		if (share) {
			setSource(share);
			setOpen(true);
			onConsumed();
		}
	}, [share, onConsumed]);
	function persist(next: Item[]) {
		try {
			localStorage.setItem(key, JSON.stringify(next));
			current.current = next;
			setItems(next);
			setError("");
			return true;
		} catch {
			setError(t("inbox.storage"));
			return false;
		}
	}
	function update(item: Item, patch: Partial<Item>) {
		return persist(
			current.current.map((x) =>
				x.text === item.text ? { ...x, ...patch } : x,
			),
		);
	}
	async function send(item: Item) {
		if (!connected || running.current) return;
		if (!update(item, { state: "sending" })) return;
		running.current = true;
		try {
			const result = await bridgeRpc<{ title: string; status: string }>(
				"mobile_import",
				{ text: item.text, reason: item.reason },
			);
			if (!active.current) return;
			const bookmark = result.status === "bookmark";
			update(item, {
				title: result.title,
				state: bookmark
					? "bookmark"
					: result.status?.toLowerCase() === "deduped"
						? "duplicate"
						: "saved",
			});
			if (!bookmark) void refresh().catch(() => undefined);
		} catch {
			if (active.current) update(item, { state: "failed" });
		} finally {
			running.current = false;
		}
	}
	function add() {
		const text = normalizeSource(source);
		if (!text) {
			setError(t("inbox.invalid"));
			return;
		}
		if (items.some((item) => item.text === text)) {
			setError(t("inbox.duplicate"));
			return;
		}
		const next: Item = { text, reason: reason.trim(), state: "waiting" };
		if (!persist([next, ...items])) return;
		setSource("");
		setReason("");
		if (connected) void send(next);
	}
	const waiting = items.filter(
		(x) => x.state === "waiting" || x.state === "failed",
	).length;
	return (
		<Dialog
			open={open}
			onOpenChange={(value) => {
				setOpen(value);
				setRemoval(null);
			}}
		>
			<Button
				variant="ghost"
				className="h-12 gap-1 px-3"
				onClick={() => setOpen(true)}
				aria-label={t("inbox.title")}
			>
				<Inbox className="size-5" />
				{t("inbox.title")}
				{waiting > 0 && (
					<span className="rounded-full bg-primary px-1.5 text-primary-foreground text-xs">
						{waiting}
					</span>
				)}
			</Button>
			<DialogContent className="max-h-[85dvh] overflow-y-auto">
				<DialogTitle>{t("inbox.title")}</DialogTitle>
				<DialogDescription>{t("inbox.hint")}</DialogDescription>
				<form
					className="grid gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						add();
					}}
				>
					<Input
						aria-label={t("inbox.source")}
						value={source}
						placeholder={t("inbox.source")}
						autoCapitalize="off"
						autoCorrect="off"
						maxLength={2048}
						onChange={(e) => setSource(e.target.value)}
					/>
					<Input
						aria-label={t("inbox.reason")}
						value={reason}
						placeholder={t("inbox.reason")}
						maxLength={500}
						onChange={(e) => setReason(e.target.value)}
					/>
					{error && (
						<p className="text-destructive text-sm" role="alert">
							{error}
						</p>
					)}
					<Button type="submit" disabled={!source.trim() || running.current}>
						{t(connected ? "inbox.submit" : "inbox.queue")}
					</Button>
				</form>
				{items.map((item) => (
					<section
						key={item.text}
						className="min-w-0 space-y-2 border-t pt-3 text-sm"
					>
						<p className="break-all font-medium">{item.title || item.text}</p>
						{item.reason && (
							<p className="break-words text-muted-foreground">{item.reason}</p>
						)}
						<div className="flex items-center gap-1">
							<span className="mr-auto text-xs" role="status">
								{t(`inbox.${item.state}`)}
							</span>
							{item.state === "sending" ? (
								<LoaderCircle className="size-4 animate-spin" />
							) : (
								<>
									{(item.state === "waiting" || item.state === "failed") && (
										<Button
											size="sm"
											disabled={!connected || running.current}
											onClick={() => void send(item)}
										>
											{t("inbox.send")}
										</Button>
									)}
									{item.title && item.state !== "bookmark" && (
										<Button
											size="sm"
											onClick={() => {
												onFind(item.title ?? "");
												setOpen(false);
											}}
										>
											{t("inbox.find")}
										</Button>
									)}
									{removal === item.text ? (
										<div className="space-y-2">
											<p>{t("inbox.remove")}</p>
											<Button
												size="sm"
												variant="ghost"
												onClick={() => setRemoval(null)}
											>
												{t("connect.cancel")}
											</Button>
											<Button
												size="sm"
												variant="destructive"
												onClick={() => {
													persist(
														current.current.filter((x) => x.text !== item.text),
													);
													setRemoval(null);
												}}
											>
												{t("inbox.delete")}
											</Button>
										</div>
									) : (
										<Button
											variant="ghost"
											size="icon"
											aria-label={t("inbox.remove")}
											onClick={() => setRemoval(item.text)}
										>
											<Trash2 className="size-4" />
										</Button>
									)}
								</>
							)}
						</div>
					</section>
				))}
			</DialogContent>
		</Dialog>
	);
}
