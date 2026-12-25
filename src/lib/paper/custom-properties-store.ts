import { createStore } from "zustand/vanilla";
import {
	type CustomProperty_Serialize,
	commands,
	type ExtraFieldSummary,
	type PropertyOption_Serialize,
} from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { callCommand } from "@/lib/platform/ipc";
import {
	notifyError,
	notifySuccess,
	notifyWarning,
} from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { patchSettings, settingsStore } from "@/lib/settings/store";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { currentVaultSession } from "@/lib/vault/store";
import { refreshLibrary, setLibraryPapers } from "./library-store";

export type CustomProperty = CustomProperty_Serialize;
export type PropertyOption = PropertyOption_Serialize;
export type PropertyType = "select" | "text";

export type { ExtraFieldSummary };

type CustomPropertiesState = {
	properties: CustomProperty[];
	loading: boolean;
	loadedVault: string | null;
};

/** Read a property's type, defaulting legacy rows (no type) to `select`. */
export function propertyType(prop: CustomProperty): PropertyType {
	return prop.type === "text" ? "text" : "select";
}

export const customPropertiesStore = createStore<CustomPropertiesState>(() => ({
	properties: [],
	loading: false,
	loadedVault: null,
}));

let latestRead = 0;
let loadedScope: AbortSignal | undefined;

export async function loadCustomProperties(
	pathOverride?: string | null,
): Promise<void> {
	const session = currentVaultSession();
	const { vaultPath } = session;
	if (pathOverride && pathOverride !== vaultPath) return;
	const request = ++latestRead;
	const currentRead = () => session.isActive() && request === latestRead;
	if (!vaultPath || !isTauri() || isRemoteVaultHandle(vaultPath)) {
		customPropertiesStore.setState({
			properties: [],
			loading: false,
			loadedVault: null,
		});
		return;
	}
	if (loadedScope !== session.signal) {
		loadedScope = session.signal;
		session.onDispose(() => {
			if (loadedScope === session.signal) {
				loadedScope = undefined;
				customPropertiesStore.setState({
					properties: [],
					loading: false,
					loadedVault: null,
				});
			}
		});
	}
	customPropertiesStore.setState({ loading: true });
	try {
		const data = await callCommand(() =>
			commands.catalogListProperties({ vaultPath }),
		);
		if (!currentRead()) return;
		customPropertiesStore.setState({
			properties: data,
			loading: false,
			loadedVault: vaultPath,
		});
		const current = settingsStore.getState().libraryColumns;
		const missing = data
			.filter((p) => !current.some((c) => c.key === `prop:${p.id}`))
			.map((p) => ({
				key: `prop:${p.id}` as const,
				visible: true,
				widthRem: 9,
			}));
		if (missing.length > 0) {
			patchSettings({
				libraryColumns: [...current, ...missing],
			});
		}
	} catch (e) {
		if (!currentRead()) return;
		notifyError(errorText(e));
		customPropertiesStore.setState({ loading: false });
	}
}

// A list already in flight can predate this write. Replace it with a read
// of the committed state so that neither the list nor its column patch goes stale.
function refreshAfterMutation() {
	if (customPropertiesStore.getState().loading) void loadCustomProperties();
}

export async function listVaultExtraFields(
	vaultPathOverride?: string | null,
): Promise<ExtraFieldSummary[]> {
	const session = currentVaultSession();
	const { vaultPath } = session;
	if (vaultPathOverride && vaultPathOverride !== vaultPath) return [];
	if (!vaultPath || !isTauri() || isRemoteVaultHandle(vaultPath)) return [];
	try {
		const fields = await callCommand(() =>
			commands.catalogListExtraFields({ vaultPath }),
		);
		return session.isActive() ? fields : [];
	} catch (e) {
		if (session.isActive()) notifyError(errorText(e));
		return [];
	}
}

export async function createCustomProperty(
	name: string,
	type: PropertyType = "select",
	options: PropertyOption[] = [],
	vaultPathOverride?: string | null,
	importExtraKey?: string | null,
): Promise<CustomProperty | null> {
	const session = currentVaultSession();
	const { vaultPath } = session;
	if (vaultPathOverride && vaultPathOverride !== vaultPath) return null;
	if (!vaultPath || !isTauri()) return null;
	const extraKey =
		type === "text" && importExtraKey?.trim() ? importExtraKey.trim() : null;
	try {
		const result = await callCommand(() =>
			commands.catalogCreateProperty({
				vaultPath,
				name,
				propertyType: type,
				options: options.map((o) => ({
					id: o.id,
					name: o.name,
					color: o.color ?? null,
				})),
				importExtraKey: extraKey,
			}),
		);
		if (!session.isActive()) return null;
		const prop = result.property;
		customPropertiesStore.setState((s) => ({
			properties: s.properties.some((p) => p.id === prop.id)
				? s.properties
				: [...s.properties, prop],
		}));
		// Add to visible columns by default
		const key = `prop:${prop.id}` as const;
		const current = settingsStore.getState().libraryColumns;
		if (!current.some((c) => c.key === key)) {
			patchSettings({
				libraryColumns: [...current, { key, visible: true, widthRem: 9 }],
			});
		}
		refreshAfterMutation();
		if (result.fileWriteFailed) {
			notifyWarning(
				i18n.t("sidebar:papersLibrary.customProperties.fileWriteFailed", {
					name: prop.name,
				}),
			);
		}
		if (extraKey) {
			const skipped = result.skippedDuplicateCount + result.skippedTooLongCount;
			if (skipped) {
				notifyWarning(
					i18n.t("sidebar:papersLibrary.customProperties.extraImportPartial", {
						name: prop.name,
						imported: result.importedCount,
						skipped,
						duplicates: result.skippedDuplicateCount,
					}),
				);
			} else if (!result.fileWriteFailed) {
				notifySuccess(
					i18n.t("sidebar:papersLibrary.customProperties.extraImportDone", {
						name: prop.name,
						imported: result.importedCount,
					}),
				);
			}
			await refreshLibrary();
		}
		return prop;
	} catch (e) {
		if (session.isActive()) notifyError(errorText(e));
		return null;
	}
}

export async function updateCustomProperty(
	property: CustomProperty,
): Promise<CustomProperty | null> {
	const session = currentVaultSession();
	const { vaultPath } = session;
	if (!vaultPath || !isTauri()) return null;
	try {
		const updated = await callCommand(() =>
			commands.catalogUpdateProperty({
				vaultPath,
				property: {
					...property,
					options: property.options.map((o) => ({
						id: o.id,
						name: o.name,
						color: o.color ?? null,
					})),
				},
			}),
		);
		if (!session.isActive()) return null;
		const old = customPropertiesStore
			.getState()
			.properties.find((p) => p.id === updated.id);
		customPropertiesStore.setState((s) => ({
			properties: s.properties.map((p) => (p.id === updated.id ? updated : p)),
		}));
		// The Host also removes assignments for any options deleted by this edit.
		const removed = new Set(
			old?.options
				.filter(
					(option) => !updated.options.some((next) => next.id === option.id),
				)
				.map((option) => option.id),
		);
		if (removed.size) removeAssignments(updated.id, removed);
		refreshAfterMutation();
		return updated;
	} catch (e) {
		if (session.isActive()) notifyError(errorText(e));
		return null;
	}
}

export async function deleteCustomProperty(
	propertyId: string,
): Promise<boolean> {
	const session = currentVaultSession();
	const { vaultPath } = session;
	if (!vaultPath || !isTauri()) return false;
	try {
		await callCommand(() =>
			commands.catalogDeleteProperty({ vaultPath, propertyId }),
		);
		if (!session.isActive()) return false;
		customPropertiesStore.setState((s) => ({
			properties: s.properties.filter((p) => p.id !== propertyId),
		}));
		// Remove from libraryColumns in settings
		const key = `prop:${propertyId}` as const;
		const current = settingsStore.getState().libraryColumns;
		if (current.some((c) => c.key === key)) {
			patchSettings({
				libraryColumns: current.filter((c) => c.key !== key),
			});
		}
		// Update local paper records in library store
		setLibraryPapers((prev) =>
			prev.map((paper) => {
				if (!paper.custom_props || !(propertyId in paper.custom_props))
					return paper;
				const nextProps = { ...paper.custom_props };
				delete nextProps[propertyId];
				return { ...paper, custom_props: nextProps };
			}),
		);
		refreshAfterMutation();
		return true;
	} catch (e) {
		if (session.isActive()) notifyError(errorText(e));
		return false;
	}
}

export async function setPaperCustomProperty(
	paperPath: string,
	propertyId: string,
	value: string | null,
): Promise<boolean> {
	const session = currentVaultSession();
	const { vaultPath } = session;
	if (!vaultPath || !isTauri()) return false;
	try {
		await callCommand(() =>
			commands.catalogSetPaperProperty({
				vaultPath,
				paperPath,
				propertyId,
				optionId: value,
			}),
		);
		if (!session.isActive()) return false;
		setLibraryPapers((prev) =>
			prev.map((p) => {
				if (p.path !== paperPath) return p;
				const custom_props = { ...(p.custom_props ?? {}) };
				const trimmed = value?.trim();
				if (trimmed) {
					custom_props[propertyId] = trimmed;
				} else {
					delete custom_props[propertyId];
				}
				return { ...p, custom_props };
			}),
		);
		refreshAfterMutation();
		return true;
	} catch (e) {
		if (session.isActive()) notifyError(errorText(e));
		return false;
	}
}

export async function createOptionAndSetCustomProperty(
	paperPath: string,
	propertyId: string,
	optionName: string,
	optionColor: string | null = null,
): Promise<boolean> {
	const session = currentVaultSession();
	const { vaultPath } = session;
	if (!vaultPath || !isTauri()) return false;
	try {
		const res = await callCommand(() =>
			commands.catalogCreateOptionAndSet({
				vaultPath,
				paperPath,
				propertyId,
				optionName,
				optionColor,
			}),
		);
		if (!session.isActive()) return false;
		const { property, paper } = res;
		customPropertiesStore.setState((s) => ({
			properties: s.properties.map((p) =>
				p.id === property.id ? property : p,
			),
		}));
		setLibraryPapers((prev) =>
			prev.map((p) =>
				p.path === paperPath ? { ...p, custom_props: paper.custom_props } : p,
			),
		);
		refreshAfterMutation();
		return true;
	} catch (e) {
		if (session.isActive()) notifyError(errorText(e));
		return false;
	}
}

export async function deleteCustomPropertyOption(
	propertyId: string,
	optionId: string,
): Promise<boolean> {
	const session = currentVaultSession();
	const { vaultPath } = session;
	if (!vaultPath || !isTauri()) return false;
	try {
		const updated = await callCommand(() =>
			commands.catalogDeletePropertyOption({
				vaultPath,
				propertyId,
				optionId,
			}),
		);
		if (!session.isActive()) return false;
		customPropertiesStore.setState((s) => ({
			properties: s.properties.map((p) => (p.id === updated.id ? updated : p)),
		}));
		removeAssignments(propertyId, new Set([optionId]));
		refreshAfterMutation();
		return true;
	} catch (e) {
		if (session.isActive()) notifyError(errorText(e));
		return false;
	}
}

function removeAssignments(propertyId: string, removed: Set<string>) {
	setLibraryPapers((prev) =>
		prev.map((paper) => {
			const value = paper.custom_props?.[propertyId];
			if (!value || !removed.has(value)) return paper;
			const custom_props = { ...paper.custom_props };
			delete custom_props[propertyId];
			return { ...paper, custom_props };
		}),
	);
}
