/**
 * A `setImmediate` that does not wait for a timer.
 *
 * workerd implements `setImmediate` as a 0 ms timeout, and a timer never fires in less than ~1 ms.
 * React and Next.js schedule their rendering work with `setImmediate` and expect it to be (almost)
 * free, as it is on Node.js. A server rendered page goes through ~10 of them one after the other,
 * so every dynamic render waits ~10 ms doing nothing.
 *
 * The implementation here keeps the semantics that matter:
 * - the callbacks of a request run in the order they were scheduled, each in its own task (the microtasks queued
 *   by a callback run before the next callback),
 * - callbacks run after the pending microtasks and after the event loop had a chance to make
 *   progress on I/O (`yieldToEventLoop`),
 * - each callback runs in the async context (`AsyncLocalStorage`) of its `setImmediate` call.
 */

type Callback = (...args: unknown[]) => void;

type NativeImmediate = unknown;

/** Runs a function in a captured async context, see `AsyncLocalStorage.snapshot()`. */
type RunInAsyncContext = (fn: Callback, ...args: unknown[]) => void;

export type FastSetImmediateOptions = {
	/** The `setImmediate` of the runtime, used as a fallback. */
	nativeSetImmediate: (callback: Callback, ...args: unknown[]) => NativeImmediate;
	/** The `clearImmediate` of the runtime, used for the values not created here. */
	nativeClearImmediate: (immediate: NativeImmediate) => void;
	/**
	 * Returns an object identifying the current request, or `undefined` outside of a request.
	 *
	 * The immediates are queued per request: a callback must never be run on behalf of another
	 * request, and a request that is aborted must not hold back the callbacks of the others.
	 * The native implementation is used when there is no request.
	 */
	getRequestScope: () => object | undefined;
	/**
	 * Returns a promise that resolves after a turn of the event loop, without going through a timer.
	 * The native implementation is used when it throws.
	 */
	yieldToEventLoop: () => Promise<unknown>;
	/**
	 * Captures the current async context, i.e. `AsyncLocalStorage.snapshot`.
	 *
	 * A trigger runs the oldest immediate of the request, which is not always the one it was created
	 * for. The context of each immediate is captured so that its callback never runs in the context of another one.
	 */
	captureAsyncContext: () => RunInAsyncContext;
	/**
	 * One in every `nativeInterval` immediates is triggered by the native implementation.
	 *
	 * It guarantees that code polling with `setImmediate` regularly waits for a real timer, should
	 * `yieldToEventLoop` ever stop yielding.
	 */
	nativeInterval?: number;
};

/** The object returned by the fast `setImmediate`, modeled after the Node.js `Immediate`. */
export class FastImmediate {
	callback: Callback | null;
	args: unknown[];
	runInAsyncContext: RunInAsyncContext;

	constructor(callback: Callback, args: unknown[], runInAsyncContext: RunInAsyncContext) {
		this.callback = callback;
		this.args = args;
		this.runInAsyncContext = runInAsyncContext;
	}

	hasRef(): boolean {
		return this.callback !== null;
	}

	// A Worker is not kept alive by its timers, there is nothing to (un)reference.
	ref(): this {
		return this;
	}

	unref(): this {
		return this;
	}

	[Symbol.dispose](): void {
		this.callback = null;
		this.args = [];
	}
}

/**
 * Creates the fast versions of `setImmediate` and `clearImmediate`.
 *
 * @param options The native implementations and the yielding primitive.
 * @returns The functions to install on `globalThis`.
 */
export function createFastSetImmediate(options: FastSetImmediateOptions) {
	const {
		nativeSetImmediate,
		nativeClearImmediate,
		getRequestScope,
		yieldToEventLoop,
		captureAsyncContext,
		nativeInterval = 128,
	} = options;

	type State = { queue: FastImmediate[]; count: number };
	const states = new WeakMap<object, State>();

	// Each trigger runs the oldest live immediate of the request, whatever the order the triggers fire in.
	const runNext = (state: State) => {
		let immediate = state.queue.shift();
		while (immediate && immediate.callback === null) {
			immediate = state.queue.shift();
		}
		if (!immediate) {
			return;
		}
		const { callback, args, runInAsyncContext } = immediate;
		immediate[Symbol.dispose]();
		runInAsyncContext(callback!, ...args);
	};

	const setImmediate = (callback: Callback, ...args: unknown[]): FastImmediate => {
		const scope = getRequestScope();
		if (scope === undefined || typeof callback !== "function") {
			// The runtime also throws its own error when the callback is not a function.
			return nativeSetImmediate(callback, ...args) as FastImmediate;
		}

		let state = states.get(scope);
		if (!state) {
			state = { queue: [], count: 0 };
			states.set(scope, state);
		}
		const trigger = runNext.bind(null, state);

		const immediate = new FastImmediate(callback, args, captureAsyncContext());
		state.queue.push(immediate);

		state.count = (state.count + 1) % nativeInterval;
		if (state.count === 0) {
			nativeSetImmediate(trigger);
			return immediate;
		}

		try {
			void yieldToEventLoop().then(trigger);
		} catch {
			nativeSetImmediate(trigger);
		}
		return immediate;
	};

	// `util.promisify(setImmediate)` and `timers/promises` resolve with the value.
	Object.defineProperty(setImmediate, Symbol.for("nodejs.util.promisify.custom"), {
		value: (value?: unknown) => new Promise((resolve) => setImmediate(resolve, value)),
	});

	const clearImmediate = (immediate: NativeImmediate): void => {
		if (immediate instanceof FastImmediate) {
			immediate[Symbol.dispose]();
		} else {
			nativeClearImmediate(immediate);
		}
	};

	return { setImmediate, clearImmediate };
}
