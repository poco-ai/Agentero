import { describe, expect, it } from "vitest";
import { emptySyncConfig, type SyncStatus } from "@/lib/sync/api";
import {
	hasCustomS3AdvancedOptions,
	hasSyncConfigChanged,
	sameMirrorTarget,
} from "@/lib/sync/sync-config-controller";

describe("sync-config-controller S3 request pacing", () => {
	it("treats positive minRequestIntervalMs as a custom S3 advanced option", () => {
		const base = emptySyncConfig("s3");
		expect(hasCustomS3AdvancedOptions(base)).toBe(false);
		expect(
			hasCustomS3AdvancedOptions({ ...base, minRequestIntervalMs: 0 }),
		).toBe(false);
		expect(
			hasCustomS3AdvancedOptions({ ...base, minRequestIntervalMs: 1200 }),
		).toBe(true);
	});

	it("keeps sameMirrorTarget invariant when only minRequestIntervalMs changes", () => {
		const a = {
			...emptySyncConfig("s3"),
			endpoint: "https://s3.example.com",
			bucket: "vault",
			prefix: "notes",
		};
		const b = { ...a, minRequestIntervalMs: 1200 };
		expect(sameMirrorTarget(a, b)).toBe(true);
	});

	it("detects changes to primary and mirror minRequestIntervalMs", () => {
		const savedPrimary = {
			...emptySyncConfig("s3"),
			endpoint: "https://s3.example.com",
			bucket: "vault",
		};
		const savedMirror = {
			...emptySyncConfig("s3"),
			endpoint: "https://mirror.example.com",
			bucket: "backup",
		};
		const status: SyncStatus = {
			configured: true,
			config: savedPrimary,
			running: false,
			lastVersion: 1,
			mirrors: [{ config: savedMirror, lastVersion: 1 }],
		};

		expect(hasSyncConfigChanged(savedPrimary, [savedMirror], status)).toBe(
			false,
		);
		expect(
			hasSyncConfigChanged(
				{ ...savedPrimary, minRequestIntervalMs: 1200 },
				[savedMirror],
				status,
			),
		).toBe(true);
		expect(
			hasSyncConfigChanged(
				savedPrimary,
				[{ ...savedMirror, minRequestIntervalMs: 800 }],
				status,
			),
		).toBe(true);
	});
});
