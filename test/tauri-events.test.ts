import type { EventCallback, UnlistenFn } from "@tauri-apps/api/event";
import type { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	emitToWindowSafe,
	listenEventSafe,
	listenWindowEventSafe,
	type ScopableTypedEventBinding,
	type TypedEventBinding,
} from "@/lib/platform/tauri-events";

const mocks = vi.hoisted(() => ({
	tauri: true,
	currentWindow: { label: "main" } as unknown as WebviewWindow,
	getWindowError: null as Error | null,
	scopedTargets: [] as unknown[],
	subscriptions: [] as Array<{
		cb: EventCallback<unknown>;
		resolve: (off: UnlistenFn) => void;
		reject: (err: unknown) => void;
		scoped: boolean;
	}>,
}));

vi.mock("@/lib/platform/tauri", () => ({ isTauri: () => mocks.tauri }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
	getCurrentWebviewWindow: () => {
		if (mocks.getWindowError) throw mocks.getWindowError;
		return mocks.currentWindow;
	},
}));

/**
 * Fake of one generated specta binding (`events.*` in `@/generated/bindings`):
 * `listen` is invoked synchronously but stays pending until the test resolves
 * it, mirroring the real IPC round-trip. Callable form binds to a window.
 */
function fakeEventBinding<T>(): ScopableTypedEventBinding<T> {
	const makeListen = (scoped: boolean) => (cb: EventCallback<T>) =>
		new Promise<UnlistenFn>((resolve, reject) => {
			mocks.subscriptions.push({
				cb: cb as EventCallback<unknown>,
				resolve,
				reject,
				scoped,
			});
		});
	const fn = (target: WebviewWindow): TypedEventBinding<T> => {
		mocks.scopedTargets.push(target);
		return { listen: makeListen(true) };
	};
	return Object.assign(fn, { listen: makeListen(false) });
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("listenEventSafe", () => {
	beforeEach(() => {
		mocks.tauri = true;
		mocks.getWindowError = null;
		mocks.scopedTargets.length = 0;
		mocks.subscriptions.length = 0;
	});

	it("unlistens even when disposed before listen resolves", async () => {
		const off = vi.fn();

		const dispose = listenEventSafe(fakeEventBinding<never>(), () => undefined);
		// The typed binding's listen is called synchronously; the IPC promise
		// is still pending here.
		expect(mocks.subscriptions).toHaveLength(1);
		dispose(); // the leaky pattern would no-op here

		mocks.subscriptions[0]?.resolve(off);
		await flush();

		expect(off).toHaveBeenCalledTimes(1);
	});

	it("delivers the unwrapped payload to the handler", async () => {
		const handler = vi.fn();

		listenEventSafe(fakeEventBinding<{ kind: string }>(), handler);
		mocks.subscriptions[0]?.cb({
			event: "window:closed",
			id: 1,
			payload: { kind: "settings" },
		});

		expect(handler).toHaveBeenCalledWith({ kind: "settings" });
	});

	it("is idempotent on repeated dispose", async () => {
		const off = vi.fn();

		const dispose = listenEventSafe(fakeEventBinding<never>(), () => undefined);
		mocks.subscriptions[0]?.resolve(off);
		await flush();

		dispose();
		dispose();
		await flush();

		expect(off).toHaveBeenCalledTimes(1);
	});

	it("suppresses payloads arriving after synchronous dispose before off runs", async () => {
		const handler = vi.fn();
		const off = vi.fn();

		const dispose = listenEventSafe(
			fakeEventBinding<{ kind: string }>(),
			handler,
		);
		dispose();
		// Event fires before the async listen resolves and invokes off().
		mocks.subscriptions[0]?.cb({
			event: "window:closed",
			id: 1,
			payload: { kind: "settings" },
		});
		expect(handler).not.toHaveBeenCalled();

		mocks.subscriptions[0]?.resolve(off);
		await flush();
		expect(off).toHaveBeenCalledTimes(1);
	});

	it("does not subscribe outside Tauri", async () => {
		mocks.tauri = false;

		const dispose = listenEventSafe(fakeEventBinding<never>(), () => undefined);
		await dispose.ready;
		dispose();

		expect(mocks.subscriptions).toHaveLength(0);
	});
});

describe("listenWindowEventSafe", () => {
	beforeEach(() => {
		mocks.tauri = true;
		mocks.getWindowError = null;
		mocks.scopedTargets.length = 0;
		mocks.subscriptions.length = 0;
	});

	it("binds to getCurrentWebviewWindow and delivers payloads", async () => {
		const handler = vi.fn();
		const off = vi.fn();

		const dispose = listenWindowEventSafe(
			fakeEventBinding<{ path: string }>(),
			handler,
		);
		expect(mocks.scopedTargets).toEqual([mocks.currentWindow]);
		expect(mocks.subscriptions).toHaveLength(1);
		expect(mocks.subscriptions[0]?.scoped).toBe(true);

		mocks.subscriptions[0]?.resolve(off);
		await dispose.ready;

		mocks.subscriptions[0]?.cb({
			event: "vault:file-changed",
			id: 1,
			payload: { path: "/vault/a.md" },
		});
		expect(handler).toHaveBeenCalledWith({ path: "/vault/a.md" });

		dispose();
		await flush();
		expect(off).toHaveBeenCalledTimes(1);
	});

	it("exposes subscribe failures through .ready while safely disposing", async () => {
		const dispose = listenWindowEventSafe(
			fakeEventBinding<never>(),
			() => undefined,
		);
		mocks.subscriptions[0]?.reject(new Error("ipc down"));
		await expect(dispose.ready).rejects.toThrow("ipc down");
		dispose();
	});

	it("suppresses payloads arriving after synchronous dispose before off runs", async () => {
		const handler = vi.fn();
		const off = vi.fn();

		const dispose = listenWindowEventSafe(
			fakeEventBinding<{ path: string }>(),
			handler,
		);
		dispose();
		mocks.subscriptions[0]?.cb({
			event: "vault:file-changed",
			id: 1,
			payload: { path: "/vault/stale.md" },
		});
		expect(handler).not.toHaveBeenCalled();

		mocks.subscriptions[0]?.resolve(off);
		await flush();
		expect(off).toHaveBeenCalledTimes(1);
	});

	it("turns a synchronous getCurrentWebviewWindow throw into a rejected .ready without throwing", async () => {
		mocks.getWindowError = new Error("webview metadata unavailable");
		const handler = vi.fn();

		let dispose!: ReturnType<typeof listenWindowEventSafe>;
		expect(() => {
			dispose = listenWindowEventSafe(
				fakeEventBinding<{ path: string }>(),
				handler,
			);
		}).not.toThrow();

		await expect(dispose.ready).rejects.toThrow("webview metadata unavailable");
		dispose();
		expect(handler).not.toHaveBeenCalled();
	});

	it("is a no-op outside Tauri", async () => {
		mocks.tauri = false;

		const dispose = listenWindowEventSafe(
			fakeEventBinding<never>(),
			() => undefined,
		);
		await dispose.ready;
		dispose();

		expect(mocks.scopedTargets).toHaveLength(0);
		expect(mocks.subscriptions).toHaveLength(0);
	});
});

describe("emitToWindowSafe", () => {
	beforeEach(() => {
		mocks.tauri = true;
	});

	it("forwards target and payload to event.emitTo inside Tauri", async () => {
		const emitTo = vi.fn(async () => undefined);
		await emitToWindowSafe({ emitTo }, "main", { action: "open-paper" });
		expect(emitTo).toHaveBeenCalledWith("main", { action: "open-paper" });
	});

	it("is a no-op outside Tauri", async () => {
		mocks.tauri = false;
		const emitTo = vi.fn(async () => undefined);
		await emitToWindowSafe({ emitTo }, "main", { action: "open-paper" });
		expect(emitTo).not.toHaveBeenCalled();
	});
});
