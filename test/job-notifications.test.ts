import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	jobNotificationTitle,
	notifyJobTerminal,
	ownsJobTerminalNotification,
} from "@/app/bootstrap/job-notifications";
import type { JobTerminalPayload_Deserialize } from "@/generated/bindings";

const mocks = vi.hoisted(() => ({
	windowLabel: "main",
	vaultPath: "/vault-a" as string | null,
	notifySystem: vi.fn(),
	paperTaskLabel: vi.fn((path: string | null | undefined) =>
		path ? `Title(${path})` : undefined,
	),
}));

vi.mock("@/lib/platform/window-label", () => ({
	currentWindowLabel: () => mocks.windowLabel,
	isWorkspaceWindowLabel: (label = mocks.windowLabel) =>
		label === "main" || label.startsWith("agentero-"),
}));

vi.mock("@/lib/vault/store", () => ({
	getVaultPath: () => mocks.vaultPath,
}));

vi.mock("@/lib/paper/task-label", () => ({
	paperTaskLabel: mocks.paperTaskLabel,
}));

vi.mock("@/lib/system/notifications", () => ({
	notifySystem: mocks.notifySystem,
}));

function terminalPayload(
	patch: Partial<JobTerminalPayload_Deserialize> = {},
): JobTerminalPayload_Deserialize {
	return {
		jobId: "job-1",
		kind: "layoutTranslate",
		vaultId: "/vault-a",
		paperId: "2401.00001",
		paperPath: "papers/nlp/2401.00001",
		notifyWindow: "main",
		timestamp: 1,
		error: null,
		...patch,
	};
}

describe("job terminal notifications", () => {
	beforeEach(() => {
		mocks.windowLabel = "main";
		mocks.vaultPath = "/vault-a";
		vi.clearAllMocks();
	});

	it("uses nested paperPath when available and falls back to papers/<paperId>", () => {
		notifyJobTerminal("completed", terminalPayload());
		expect(mocks.paperTaskLabel).toHaveBeenCalledWith("papers/nlp/2401.00001");
		expect(mocks.notifySystem).toHaveBeenCalledWith(
			expect.objectContaining({
				body: expect.stringContaining("Title(papers/nlp/2401.00001)"),
				key: "job:job-1:completed",
			}),
		);

		vi.clearAllMocks();
		notifyJobTerminal(
			"completed",
			terminalPayload({ jobId: "job-2", paperPath: null }),
		);
		expect(mocks.paperTaskLabel).toHaveBeenCalledWith("papers/2401.00001");
	});

	it("includes citationCheck and claimCheck titles and omits latexCompile", () => {
		expect(jobNotificationTitle("citationCheck")).toBeTruthy();
		expect(jobNotificationTitle("claimCheck")).toBeTruthy();
		expect(jobNotificationTitle("latexCompile")).toBeUndefined();

		notifyJobTerminal(
			"completed",
			terminalPayload({ jobId: "job-cite", kind: "citationCheck" }),
		);
		notifyJobTerminal(
			"failed",
			terminalPayload({
				jobId: "job-claim",
				kind: "claimCheck",
				error: "provider timeout",
			}),
		);
		expect(mocks.notifySystem).toHaveBeenCalledTimes(2);
	});

	it("routes ownership by active vault and notifyWindow across multi-window workspaces", () => {
		// Secondary workspace holding Vault B notifies for Vault B even when main holds Vault A.
		mocks.windowLabel = "agentero-2";
		mocks.vaultPath = "/vault-b";
		const vaultBJob = terminalPayload({
			vaultId: "/vault-b",
			notifyWindow: "agentero-2",
		});
		expect(ownsJobTerminalNotification(vaultBJob)).toBe(true);

		// Main holding Vault A ignores Vault B.
		mocks.windowLabel = "main";
		mocks.vaultPath = "/vault-a";
		expect(ownsJobTerminalNotification(vaultBJob)).toBe(false);

		// Two workspaces on the same vault: only notifyWindow fires (no double notifications).
		mocks.windowLabel = "agentero-2";
		mocks.vaultPath = "/vault-a";
		expect(
			ownsJobTerminalNotification(
				terminalPayload({ vaultId: "/vault-a", notifyWindow: "main" }),
			),
		).toBe(false);

		// Popouts never own notifications.
		mocks.windowLabel = "doc-1";
		expect(
			ownsJobTerminalNotification(
				terminalPayload({ vaultId: "/vault-a", notifyWindow: "doc-1" }),
			),
		).toBe(false);
		mocks.windowLabel = "feature-agent";
		expect(
			ownsJobTerminalNotification(
				terminalPayload({ vaultId: "/vault-a", notifyWindow: "feature-agent" }),
			),
		).toBe(false);

		// Global jobs (empty vaultId) fire only in notifyWindow.
		mocks.windowLabel = "agentero-2";
		expect(
			ownsJobTerminalNotification(
				terminalPayload({
					kind: "modelDownload",
					vaultId: "",
					notifyWindow: "agentero-2",
				}),
			),
		).toBe(true);
		expect(
			ownsJobTerminalNotification(
				terminalPayload({
					kind: "modelDownload",
					vaultId: "",
					notifyWindow: "main",
				}),
			),
		).toBe(false);
	});
});
