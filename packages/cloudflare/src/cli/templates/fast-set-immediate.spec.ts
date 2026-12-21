import { AsyncLocalStorage } from "node:async_hooks";
import { promisify } from "node:util";

import { describe, expect, test, vi } from "vitest";

import { createFastSetImmediate, FastImmediate } from "./fast-set-immediate.js";

const requestScope = new AsyncLocalStorage<object>();

/** Runs the test in a request. */
function inRequest<T>(fn: () => Promise<T>): () => Promise<T> {
	return () => requestScope.run({}, fn);
}

function setup(overrides: Partial<Parameters<typeof createFastSetImmediate>[0]> = {}) {
	const nativeSetImmediate = vi.fn((callback: (...args: unknown[]) => void, ...args: unknown[]) =>
		globalThis.setImmediate(callback, ...args)
	);
	const nativeClearImmediate = vi.fn((immediate: unknown) => globalThis.clearImmediate(immediate as never));
	// A macrotask that is not an immediate, as reading a body is in workerd.
	const yieldToEventLoop = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
	const fast = createFastSetImmediate({
		getRequestScope: () => requestScope.getStore(),
		nativeSetImmediate,
		nativeClearImmediate,
		yieldToEventLoop,
		captureAsyncContext: () => AsyncLocalStorage.snapshot(),
		...overrides,
	});
	return { ...fast, nativeSetImmediate, nativeClearImmediate, yieldToEventLoop };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("createFastSetImmediate", () => {
	test(
		"runs the callbacks in order, with their arguments, without the native implementation",
		inRequest(async () => {
			const { setImmediate, nativeSetImmediate } = setup();
			const calls: unknown[] = [];

			setImmediate((...args) => calls.push(["a", ...args]), 1, 2);
			setImmediate(() => calls.push(["b"]));
			expect(calls).toEqual([]);

			await flush();
			expect(calls).toEqual([["a", 1, 2], ["b"]]);
			expect(nativeSetImmediate).not.toHaveBeenCalled();
		})
	);

	test(
		"runs the callbacks after the pending microtasks",
		inRequest(async () => {
			const { setImmediate } = setup();
			const calls: string[] = [];

			let chain = Promise.resolve();
			for (let i = 0; i < 20; i++) {
				chain = chain.then(() => {});
			}
			void chain.then(() => calls.push("microtasks"));
			setImmediate(() => calls.push("immediate"));

			await flush();
			expect(calls).toEqual(["microtasks", "immediate"]);
		})
	);

	test(
		"runs the microtasks of a callback before the next callback",
		inRequest(async () => {
			const { setImmediate } = setup();
			const calls: string[] = [];

			setImmediate(() => {
				calls.push("a");
				queueMicrotask(() => calls.push("a microtask"));
			});
			setImmediate(() => calls.push("b"));

			await flush();
			expect(calls).toEqual(["a", "a microtask", "b"]);
		})
	);

	test(
		"keeps the order when the triggers fire out of order",
		inRequest(async () => {
			const resolvers: (() => void)[] = [];
			const { setImmediate } = setup({
				yieldToEventLoop: () => new Promise<void>((resolve) => resolvers.push(resolve)),
			});
			const calls: string[] = [];

			setImmediate(() => calls.push("a"));
			setImmediate(() => calls.push("b"));
			resolvers[1]!();
			await flush();
			expect(calls).toEqual(["a"]);
			resolvers[0]!();
			await flush();
			expect(calls).toEqual(["a", "b"]);
		})
	);

	test(
		"does not run a cleared immediate",
		inRequest(async () => {
			const { setImmediate, clearImmediate, nativeClearImmediate } = setup();
			const calls: string[] = [];

			const a = setImmediate(() => calls.push("a"));
			const b = setImmediate(() => calls.push("b"));
			expect(a).toBeInstanceOf(FastImmediate);
			expect(a.hasRef()).toBe(true);
			expect(a.unref().ref()).toBe(a);

			clearImmediate(a);
			expect(a.hasRef()).toBe(false);

			await flush();
			expect(calls).toEqual(["b"]);
			expect(b.hasRef()).toBe(false);
			expect(nativeClearImmediate).not.toHaveBeenCalled();
		})
	);

	test(
		"forwards the values it did not create to the native clearImmediate",
		inRequest(async () => {
			const { clearImmediate, nativeClearImmediate } = setup();
			const native = globalThis.setImmediate(() => {});

			clearImmediate(native);
			clearImmediate(undefined);
			expect(nativeClearImmediate).toHaveBeenCalledTimes(2);
		})
	);

	test(
		"keeps the async context of the call",
		inRequest(async () => {
			const { setImmediate } = setup();
			const storage = new AsyncLocalStorage<string>();

			const store = await new Promise((resolve) => {
				storage.run("request", () => setImmediate(() => resolve(storage.getStore())));
			});
			expect(store).toBe("request");
		})
	);

	test(
		"runs each callback in its own async context when the triggers fire out of order",
		inRequest(async () => {
			// The trigger of the first immediate fires last.
			const delays = [10, 0];
			const { setImmediate } = setup({
				yieldToEventLoop: () => new Promise<void>((resolve) => setTimeout(resolve, delays.shift())),
			});
			const storage = new AsyncLocalStorage<string>();
			const stores: unknown[] = [];

			storage.run("a", () => setImmediate(() => stores.push(storage.getStore())));
			storage.run("b", () => setImmediate(() => stores.push(storage.getStore())));
			await flush();

			expect(stores).toEqual(["a", "b"]);
		})
	);

	test(
		"triggers one in every `nativeInterval` immediates natively",
		inRequest(async () => {
			const { setImmediate, nativeSetImmediate, yieldToEventLoop } = setup({ nativeInterval: 3 });
			const calls: number[] = [];

			for (let i = 0; i < 7; i++) {
				setImmediate(() => calls.push(i));
			}

			await flush();
			expect(calls).toEqual([0, 1, 2, 3, 4, 5, 6]);
			expect(nativeSetImmediate).toHaveBeenCalledTimes(2);
			expect(yieldToEventLoop).toHaveBeenCalledTimes(5);
		})
	);

	test(
		"falls back to the native implementation when yielding is not possible",
		inRequest(async () => {
			const { setImmediate, nativeSetImmediate } = setup({
				yieldToEventLoop: () => {
					throw new Error("Disallowed operation called within global scope");
				},
			});
			const calls: string[] = [];

			setImmediate(() => calls.push("a"));

			await flush();
			expect(calls).toEqual(["a"]);
			expect(nativeSetImmediate).toHaveBeenCalledTimes(1);
		})
	);

	test(
		"supports util.promisify",
		inRequest(async () => {
			const { setImmediate } = setup();

			await expect(promisify(setImmediate as never)("value" as never)).resolves.toBe("value");
		})
	);

	test("uses the native implementation outside of a request", async () => {
		const { setImmediate, nativeSetImmediate, yieldToEventLoop } = setup();
		const calls: string[] = [];

		requestScope.exit(() => setImmediate(() => calls.push("a")));

		await flush();
		expect(calls).toEqual(["a"]);
		expect(nativeSetImmediate).toHaveBeenCalledTimes(1);
		expect(yieldToEventLoop).not.toHaveBeenCalled();
	});

	test("does not run a callback on behalf of another request", async () => {
		const resolvers: (() => void)[] = [];
		const { setImmediate } = setup({
			yieldToEventLoop: () => new Promise<void>((resolve) => resolvers.push(resolve)),
		});
		const calls: string[] = [];

		// The first request is aborted: its trigger never fires.
		requestScope.run({}, () => setImmediate(() => calls.push("aborted")));
		requestScope.run({}, () => setImmediate(() => calls.push("other")));
		resolvers[1]!();

		await flush();
		expect(calls).toEqual(["other"]);
	});
});
