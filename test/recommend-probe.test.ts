import { describe, expect, it } from "vitest";
import {
	ERR_NO_EMBEDDING,
	ERR_PROBE_FAILED,
	isProbeFailedError,
	probeErrorDetail,
} from "@/lib/recommend";

describe("isProbeFailedError", () => {
	it("matches both the bare marker and host messages with a detail suffix", () => {
		expect(isProbeFailedError(ERR_PROBE_FAILED)).toBe(true);
		expect(isProbeFailedError(new Error(ERR_PROBE_FAILED))).toBe(true);
		expect(
			isProbeFailedError(
				new Error(
					`${ERR_PROBE_FAILED}: embeddings endpoint returned 401 Unauthorized`,
				),
			),
		).toBe(true);
		expect(isProbeFailedError(`  ${ERR_PROBE_FAILED}: empty base URL  `)).toBe(
			true,
		);
	});

	it("does not match unrelated markers or prefix collisions", () => {
		expect(isProbeFailedError(ERR_NO_EMBEDDING)).toBe(false);
		expect(isProbeFailedError(`${ERR_PROBE_FAILED}_extra`)).toBe(false);
		expect(isProbeFailedError(new Error("network timeout"))).toBe(false);
	});
});

describe("probeErrorDetail", () => {
	it("strips the internal probe_failed prefix and preserves actionable detail", () => {
		expect(
			probeErrorDetail(
				new Error(
					`${ERR_PROBE_FAILED}: embeddings endpoint returned 404 Not Found: route not found`,
				),
			),
		).toBe("embeddings endpoint returned 404 Not Found: route not found");
	});

	it("returns null for bare markers or blank errors", () => {
		expect(probeErrorDetail(ERR_PROBE_FAILED)).toBeNull();
		expect(probeErrorDetail(`${ERR_PROBE_FAILED}:   `)).toBeNull();
		expect(probeErrorDetail(ERR_NO_EMBEDDING)).toBeNull();
		expect(probeErrorDetail("")).toBeNull();
	});

	it("redacts API keys and Bearer tokens from error messages", () => {
		const secret = "sk-live-super-secret-token-9876";
		const detail = probeErrorDetail(
			new Error(
				`${ERR_PROBE_FAILED}: unauthorized for key ${secret} (Authorization: Bearer ${secret})`,
			),
			[secret, "********", undefined],
		);
		expect(detail).not.toBeNull();
		expect(detail).not.toContain(secret);
		expect(detail).toContain("***");
		expect(detail).toContain("Bearer ***");
	});

	it("redacts standalone Bearer tokens even when secrets list is empty", () => {
		const detail = probeErrorDetail(
			new Error(
				`${ERR_PROBE_FAILED}: rejected Authorization: Bearer sk-abc123`,
			),
		);
		expect(detail).toBe("rejected Authorization: Bearer ***");
		expect(detail).not.toContain("sk-abc123");
	});

	it("collapses whitespace and truncates very long responses", () => {
		const longMsg = `${ERR_PROBE_FAILED}: ${"error line\n".repeat(40)}`;
		const detail = probeErrorDetail(longMsg);
		expect(detail).not.toBeNull();
		expect(detail).not.toContain("\n");
		expect(detail?.length).toBeLessThanOrEqual(180);
		expect(detail?.endsWith("…")).toBe(true);
	});
});
