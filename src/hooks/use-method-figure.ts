import { useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import { useFigureSelection } from "@/hooks/use-figure-selection";
import { errorText } from "@/lib/core/error";
import { mapLimit } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import { pipelineLabels } from "@/lib/writing/method-figure/pipeline";
import {
	referencePreview,
	styleReference,
} from "@/lib/writing/method-figure/references";
import {
	createFigureStudio,
	figureSelection,
} from "@/lib/writing/method-figure/studio";

export function useMethodFigure(
	vault: string,
	root: string,
	source: string,
	enabled: boolean,
) {
	const studio = useMemo(() => createFigureStudio(vault, root), [vault, root]);
	useEffect(() => studio.follow(source), [studio, source]);
	const state = useStore(studio.store);
	const selection = figureSelection(state);
	const versions = state.ledger?.versions ?? [];
	const { version } = selection;
	const parent = versions.find((v) => v.id === version?.parent);
	const [images, setImages] = useState<{
		id: string;
		current?: string;
		previous?: string;
	}>();
	const labels = useMemo(() => {
		if (!version?.plan) return [];
		try {
			return pipelineLabels(version.plan).labels;
		} catch {
			return [];
		}
	}, [version?.plan]);
	const [editing, setEditing] = useState(false);
	const [filter, setFilter] = useState("");
	const [elapsed, setElapsed] = useState(0);
	const working = state.stage !== undefined;
	const locked =
		working &&
		!(
			state.stage === "reviewing" &&
			version?.format === "image" &&
			!state.preview
		);
	const editor = useFigureSelection(
		state.view,
		state.regions,
		(regions) => studio.store.setState({ regions, format: "image" }),
		locked,
		version?.regions,
	);
	const [ratio, setRatio] = useState(16 / 9);
	const [settings, setSettings] = useState(false);
	const [connecting, setConnecting] = useState(false);
	const [libraryOpen, setLibraryOpen] = useState(false);
	const [thumbs, setThumbs] = useState<Record<string, string | null>>({});
	const [limit, more] = useState(6);
	const [contextOpen, setContextOpen] = useState(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [approve, setApprove] = useState(false);
	const [reviewOpen, setReviewOpen] = useState(false);
	const image = state.format === "image";
	const { context } = selection;
	const create = !version || state.fresh;
	const canGenerate =
		!!state.ledger &&
		!selection.missingTarget &&
		!editor.compare &&
		!working &&
		(image
			? ((create && !!context.method.trim()) ||
					!!state.request.trim() ||
					state.regions.some((r) => r.note.trim())) &&
				state.regions.every((r) => r.note.trim() || state.request.trim())
			: !!context.method.trim() && !!context.caption.trim());
	const send = async () => {
		if (!canGenerate) return;
		if (
			image &&
			state.model !== "external" &&
			state.credential === "missing" &&
			!(await studio.connected())
		) {
			setConnecting(true);
			return;
		}
		editor.setCompare(false);
		void studio.generate();
	};
	useEffect(() => {
		if (!state.stage) return;
		const start = Date.now();
		setElapsed(0);
		const timer = setInterval(
			() => setElapsed(Math.floor((Date.now() - start) / 1000)),
			1000,
		);
		return () => clearInterval(timer);
	}, [state.stage]);
	useEffect(() => {
		if (!enabled) return;
		setThumbs({});
		setFilter("");
		more(6);
		setLibraryOpen(false);
		return studio.connect();
	}, [studio, enabled]);
	useEffect(() => {
		if (!version) return;
		let live = true;
		void Promise.all([
			studio.preview(version),
			parent ? studio.preview(parent).catch(() => undefined) : undefined,
		])
			.then(([current, previous]) => {
				if (live) setImages({ id: version.id, current, previous });
			})
			.catch((error) => {
				if (live) notifyError(errorText(error));
			});
		return () => {
			live = false;
		};
	}, [studio, version, parent]);
	useEffect(() => {
		if (!historyOpen || !state.ledger) return;
		let live = true;
		const { versions, best } = state.ledger;
		// Keep long histories cheap. Load the recent comparisons and the best
		// version on demand, never embedding image payloads in the ledger.
		const pending = versions.filter(
			(v, i) =>
				(i >= versions.length - 8 || v.id === best) && !(v.id in thumbs),
		);
		if (!pending.length) return;
		const updates: Record<string, string | null> = {};
		void mapLimit(pending.reverse(), 2, async (v) => {
			if (!live) return;
			const url = await studio.preview(v).catch(() => undefined);
			if (live)
				updates[v.id] = url
					? await styleReference(url).catch(() => null)
					: null;
		}).then(() => {
			if (live) setThumbs((saved) => ({ ...saved, ...updates }));
		});
		return () => {
			live = false;
		};
	}, [historyOpen, state.ledger, studio, thumbs]);
	const refs = useMemo(
		() =>
			state.refs.filter((ref) =>
				`${ref.title} ${ref.venue} ${ref.figure.title}`
					.toLowerCase()
					.includes(filter.trim().toLowerCase()),
			),
		[filter, state.refs],
	);
	useEffect(() => {
		if (!libraryOpen || !enabled) return;
		const c = new AbortController();
		const timer = setTimeout(() => {
			const visible = refs.slice(0, limit);
			const missing = visible.filter((r) => !(r.key in thumbs));
			if (!missing.length) return;
			const updates: Record<string, string | null> = {};
			void mapLimit(missing, 2, async (r) => {
				if (c.signal.aborted) return;
				const url =
					state.previews[r.key] ??
					(await referencePreview(vault, r, c.signal).catch(() => null));
				const thumb = url ? await styleReference(url).catch(() => null) : null;
				if (!c.signal.aborted) {
					updates[r.key] = thumb;
				}
			}).then(() => {
				if (!c.signal.aborted) setThumbs((prev) => ({ ...prev, ...updates }));
			});
		}, 140);
		return () => {
			c.abort();
			clearTimeout(timer);
		};
	}, [refs, libraryOpen, enabled, vault, limit, state.previews, thumbs]);

	return {
		...state,
		...selection,
		image,
		create,
		canGenerate,
		send,
		editor,
		ratio,
		setRatio,
		settings,
		setSettings,
		connecting,
		setConnecting,
		libraryOpen,
		setLibraryOpen,
		thumbs,
		more,
		limit,
		contextOpen,
		setContextOpen,
		historyOpen,
		setHistoryOpen,
		approve,
		setApprove,
		reviewOpen,
		setReviewOpen,
		studio,
		locked,
		async openImage(from: File | "picker" | "project") {
			await studio.loadImage(from);
			const next = studio.store.getState().view;
			if (next && next !== state.view) editor.setOpen(true);
		},
		versions,
		labels,
		editing,
		setEditing,
		filter,
		setFilter: (value: string) => {
			more(6);
			setFilter(value);
		},
		choices: refs.slice(0, limit),
		hasMore: refs.length > limit,
		set: studio.store.setState,
		preview:
			state.preview ??
			(images?.id === version?.id ? images?.current : undefined),
		previous: images?.id === version?.id ? images?.previous : undefined,
		number: (id: string | null | undefined) =>
			versions.findIndex((v) => v.id === id) + 1,
		busy: working,
		elapsed,
		permission: state.permissions[0],
	};
}
