import { useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/platform/notify";
import { pipelineLabels } from "@/lib/writing/method-figure/pipeline";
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
	const studio = useMemo(
		() => createFigureStudio(vault, root, source),
		[vault, root, source],
	);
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
	useEffect(() => {
		if (!working) return;
		const start = Date.now();
		setElapsed(0);
		const timer = setInterval(
			() => setElapsed(Math.floor((Date.now() - start) / 1000)),
			1000,
		);
		return () => clearInterval(timer);
	}, [working]);
	useEffect(() => (enabled ? studio.connect() : undefined), [studio, enabled]);
	useEffect(() => {
		if (!version) return;
		let live = true;
		void Promise.all([
			studio.preview(version),
			parent ? studio.preview(parent) : undefined,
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
	const refs = state.refs
		.filter((ref) =>
			`${ref.title} ${ref.venue} ${ref.figure.title}`
				.toLowerCase()
				.includes(filter.trim().toLowerCase()),
		)
		.slice(0, 24);
	return {
		...state,
		...selection,
		studio,
		versions,
		labels,
		editing,
		setEditing,
		filter,
		setFilter,
		choices: refs,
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
