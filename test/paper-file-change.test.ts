import { describe, expect, it } from "vitest";
import { payloadAffectsLibrary } from "@/lib/paper/file-change";

describe("payloadAffectsLibrary", () => {
	it("refreshes for an externally modified paper metadata sidecar", () => {
		expect(
			payloadAffectsLibrary("modify", ["/vault/papers/one/metadata.json"]),
		).toBe(true);
	});

	it("does not refresh for ordinary paper note edits", () => {
		expect(
			payloadAffectsLibrary("modify", ["/vault/papers/one/NOTES.md"]),
		).toBe(false);
	});

	it("still refreshes for structural changes under papers", () => {
		expect(
			payloadAffectsLibrary("create", ["/vault/papers/one/metadata.json"]),
		).toBe(true);
	});

	it("ignores changes to paper assets", () => {
		expect(
			payloadAffectsLibrary("modify", ["/vault/papers/one/source/layout.json"]),
		).toBe(false);
	});
});
