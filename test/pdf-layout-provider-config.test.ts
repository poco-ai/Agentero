import { describe, expect, it } from "vitest";
import { layoutBackendsAfterClearingProvider } from "@/lib/pdf/layout/provider-config";
import {
	LAYOUT_PROVIDERS,
	layoutProviderCard,
	mergeProviderCards,
	PARSER_PROVIDERS,
} from "@/lib/pdf/layout/providers";
import {
	hasAutoFailoverBackup,
	resolveRemoteLayoutProviderChain,
} from "@/lib/pdf/layout/remote-failover";
import {
	DEFAULT_LAYOUT_SETTINGS,
	type LayoutSettings,
} from "@/lib/settings/pdf-layout";

function layoutWith(
	partial: Partial<LayoutSettings> &
		Pick<LayoutSettings, "backend" | "parserBackend">,
): LayoutSettings {
	return {
		...DEFAULT_LAYOUT_SETTINGS,
		providerConfigs: {},
		...partial,
	};
}

describe("layoutBackendsAfterClearingProvider", () => {
	it("falls layout backend back to local when it pointed at the cleared provider", () => {
		const next = layoutBackendsAfterClearingProvider(
			layoutWith({ backend: "paddle", parserBackend: "local" }),
			"paddle",
		);
		expect(next).toEqual({ backend: "local", parserBackend: "local" });
	});

	it("falls parser backend back to local when it pointed at the cleared provider", () => {
		const next = layoutBackendsAfterClearingProvider(
			layoutWith({ backend: "local", parserBackend: "mineru" }),
			"mineru",
		);
		expect(next).toEqual({ backend: "local", parserBackend: "local" });
	});

	it("falls both backends when both pointed at the cleared provider", () => {
		const next = layoutBackendsAfterClearingProvider(
			layoutWith({ backend: "paddle", parserBackend: "paddle" }),
			"paddle",
		);
		expect(next).toEqual({ backend: "local", parserBackend: "local" });
	});

	it("leaves unrelated backends unchanged", () => {
		const next = layoutBackendsAfterClearingProvider(
			layoutWith({ backend: "mineru", parserBackend: "openaiCompatible" }),
			"paddle",
		);
		expect(next).toEqual({
			backend: "mineru",
			parserBackend: "openaiCompatible",
		});
	});

	it("falls both backends when both pointed at llamaparse", () => {
		const next = layoutBackendsAfterClearingProvider(
			layoutWith({ backend: "llamaparse", parserBackend: "llamaparse" }),
			"llamaparse",
		);
		expect(next).toEqual({ backend: "local", parserBackend: "local" });
	});

	it("only resets parserBackend for openaiCompatible (not a layout backend)", () => {
		const next = layoutBackendsAfterClearingProvider(
			layoutWith({ backend: "paddle", parserBackend: "openaiCompatible" }),
			"openaiCompatible",
		);
		expect(next).toEqual({
			backend: "paddle",
			parserBackend: "local",
		});
	});
});

describe("provider card descriptors", () => {
	// The MinerU self-hosted switch is rendered from this flag, so it must
	// survive `layoutProviderCard` + the layout and parser card merge.
	it("keeps supportsSelfHosted on the merged MinerU card only", () => {
		const mineru = mergeProviderCards([
			layoutProviderCard(LAYOUT_PROVIDERS.mineru),
			PARSER_PROVIDERS.mineru,
		]);
		expect(mineru).toHaveLength(1);
		expect(mineru[0]?.supportsSelfHosted).toBe(true);

		const paddle = mergeProviderCards([
			layoutProviderCard(LAYOUT_PROVIDERS.paddle),
			PARSER_PROVIDERS.paddle,
		]);
		expect(paddle[0]?.supportsSelfHosted).toBeUndefined();

		const llamaparse = mergeProviderCards([
			layoutProviderCard(LAYOUT_PROVIDERS.llamaparse),
			PARSER_PROVIDERS.llamaparse,
		]);
		expect(llamaparse).toHaveLength(1);
		expect(llamaparse[0]).toMatchObject({
			id: "llamaparse",
			requiresApiKey: true,
			supportsBaseUrl: true,
			supportsModel: true,
		});
		expect(llamaparse[0]?.supportsSelfHosted).toBeUndefined();
		expect(LAYOUT_PROVIDERS.llamaparse.sidecarMode).toBe("llamaparse-layout");
	});
});

describe("remote layout failover", () => {
	const cfg = (
		overrides: Partial<LayoutSettings["providerConfigs"]["paddle"]> = {},
	) => ({
		apiKey: "",
		baseUrl: "",
		model: "",
		prompt: "",
		language: "ch",
		isOcr: false,
		selfHosted: false,
		...overrides,
	});

	it("respects autoFailover and excludes self-hosted MinerU as primary or backup", () => {
		const cloud = layoutWith({
			backend: "paddle",
			providerConfigs: {
				paddle: cfg({ apiKey: "p" }),
				mineru: cfg({ apiKey: "m" }),
				openaiCompatible: cfg({ apiKey: "o" }),
			},
		});
		expect(resolveRemoteLayoutProviderChain(cloud).map((p) => p.id)).toEqual([
			"paddle",
		]);
		expect(
			resolveRemoteLayoutProviderChain({ ...cloud, autoFailover: true }).map(
				(p) => p.id,
			),
		).toEqual(["paddle", "mineru"]);
		expect(hasAutoFailoverBackup(cloud)).toBe(true);

		const selfHostedPrimary = layoutWith({
			backend: "mineru",
			autoFailover: true,
			providerConfigs: {
				paddle: cfg({ apiKey: "p" }),
				mineru: cfg({ selfHosted: true, baseUrl: "http://127.0.0.1:8012" }),
			},
		});
		expect(
			resolveRemoteLayoutProviderChain(selfHostedPrimary).map((p) => p.id),
		).toEqual(["mineru"]);
		expect(hasAutoFailoverBackup(selfHostedPrimary)).toBe(false);

		const selfHostedBackup = layoutWith({
			backend: "paddle",
			autoFailover: true,
			providerConfigs: {
				paddle: cfg({ apiKey: "p" }),
				mineru: cfg({ selfHosted: true, baseUrl: "http://127.0.0.1:8012" }),
			},
		});
		expect(
			resolveRemoteLayoutProviderChain(selfHostedBackup).map((p) => p.id),
		).toEqual(["paddle"]);
		expect(hasAutoFailoverBackup(selfHostedBackup)).toBe(false);
	});
});
