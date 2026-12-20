/**
 * Stateless failover helpers for remote layout analysis.
 * Host engines emit `layout_provider_unavailable` only on availability,
 * throttling, timeout, or clearly transient upstream failures.
 */

import {
	isRemoteLayoutProvider,
	LAYOUT_PROVIDERS,
	layoutProviderCard,
	layoutProviderFor,
	type RemoteLayoutProviderDescriptor,
} from "@/lib/pdf/layout/providers";
import type { ApiError } from "@/lib/platform/ipc";
import type { LayoutSettings } from "@/lib/settings/pdf-layout";

export const LAYOUT_PROVIDER_UNAVAILABLE_CODE = "layout_provider_unavailable";

function isSelfHostedMineru(
	id: string,
	providerConfigs: LayoutSettings["providerConfigs"] | undefined,
): boolean {
	return id === "mineru" && providerConfigs?.mineru?.selfHosted === true;
}

export function isLayoutProviderUnavailableError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error as ApiError).code === LAYOUT_PROVIDER_UNAVAILABLE_CODE
	);
}

/**
 * Resolve the remote layout provider chain for one run. Each candidate appears
 * at most once; self-hosted MinerU is excluded as both primary and backup.
 */
export function resolveRemoteLayoutProviderChain(
	layout: Pick<LayoutSettings, "backend"> & {
		autoFailover?: boolean;
		providerConfigs?: LayoutSettings["providerConfigs"];
	},
): RemoteLayoutProviderDescriptor[] {
	const primary = layoutProviderFor(layout.backend);
	if (!primary || !isRemoteLayoutProvider(primary)) return [];
	if (!layout.autoFailover) return [primary];
	if (isSelfHostedMineru(primary.id, layout.providerConfigs)) return [primary];

	const configs = layout.providerConfigs ?? {};
	const chain: RemoteLayoutProviderDescriptor[] = [primary];
	for (const descriptor of Object.values(LAYOUT_PROVIDERS)) {
		if (!isRemoteLayoutProvider(descriptor) || descriptor.id === primary.id) {
			continue;
		}
		const card = layoutProviderCard(descriptor);
		const config = configs[descriptor.id];
		if (!card || !config || isSelfHostedMineru(descriptor.id, configs)) {
			continue;
		}
		if (card.requiresApiKey && config.apiKey.trim().length > 0) {
			chain.push(descriptor);
		}
	}
	return chain;
}

/** True when the selected remote layout backend has a ready cloud backup. */
export function hasAutoFailoverBackup(layout: LayoutSettings): boolean {
	return (
		layout.backend !== "local" &&
		resolveRemoteLayoutProviderChain({ ...layout, autoFailover: true }).length >
			1
	);
}
