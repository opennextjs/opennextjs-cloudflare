/**
 * Emulates Node.js nextTick, `_idleStart` timer groups, and post-timer check phases on workerd
 * using `unhandled_rejection_after_microtask_checkpoint` (default from 2026-03-03).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import process from "node:process";
import timers from "node:timers";

type Snapshot = <R, TArgs extends unknown[]>(fn: (...args: TArgs) => R, ...args: TArgs) => R;

type Callback = (...args: unknown[]) => unknown;

export interface EventLoopHost {
	queueMicrotask(callback: () => void): void;
	reject(): unknown;
	nextTick(callback: Callback, ...args: unknown[]): void;
	setTimeout<T>(callback: (arg: T) => void, delay: number | undefined, arg: T): unknown;
	clearTimeout(timer: unknown): void;
	setImmediate<T>(callback: (arg: T) => void, arg: T): unknown;
	clearImmediate(immediate: unknown): void;
	/** Resolves after one runtime turn: after in-memory body reads, before external I/O. */
	turn(): Promise<unknown>;
	snapshot(): Snapshot;
	currentRequest(): object | undefined;
	reportError(error: unknown): void;
	onBlocked(request?: object, stageCancelled?: boolean): void;
	onTaskStart?(): void;
	onAbandonTask?(ticks: Tick[], discard: boolean): void;
	now(): number;
}

const PENDING = 0;
const QUEUED = 1;
const DONE = 2;
const CANCELLED = 3;

interface Entry {
	callback: Callback;
	args: unknown[];
	self: unknown;
	run: Snapshot | null;
	state: number;
}

interface TimerEntry extends Entry {
	delay: number;
	key: number;
	numericId: number | undefined;
	group: TimerEntry[] | null;
	replacement: unknown;
	timer: unknown;
}

interface Tick {
	callback: Callback;
	args: unknown[];
	run: Snapshot;
}

interface Parked {
	ticks: Tick[];
	tasks: Entry[];
}

interface ActivePhase {
	readonly entries: Entry[];
	readonly atomic: boolean;
	index: number;
}

interface RequestState {
	request: object;
	ticks: Tick[];
	phase: ActivePhase | null;
	budget: number;
	inFrame: boolean;
	wanted: number;
	wantedAt: number;
	sentinel: unknown;
	queue: Immediate[];
	native: unknown;
	soon: boolean;
	watchdog: unknown;
	parked: Parked | null;
}

export class Immediate implements Entry {
	state = QUEUED;
	self: unknown = this;
	#ref = true;

	constructor(
		public callback: Callback,
		public args: unknown[],
		public run: Snapshot | null
	) {}

	hasRef(): boolean {
		return this.#ref && this.state === QUEUED;
	}

	ref(): this {
		this.#ref = true;
		return this;
	}

	unref(): this {
		this.#ref = false;
		return this;
	}

	[Symbol.dispose](): void {
		if (this.state === QUEUED) this.state = CANCELLED;
	}
}

const KEY_STEP = 0x100000;
const PROMISIFY = Symbol.for("nodejs.util.promisify.custom");
const EMPTY_ARGS: unknown[] = [];

function isCallback(value: unknown): value is Callback {
	return typeof value === "function";
}

function call(entry: Entry): unknown {
	return Reflect.apply(entry.callback, entry.self, entry.args);
}

export type EventLoop = ReturnType<typeof createEventLoop>;

export function createEventLoop(host: EventLoopHost) {
	let activeTask: RequestState | null = null;
	let generation = 0;

	const timerEntries = new WeakMap<object, TimerEntry>();
	const leaders = new Map<number, WeakRef<TimerEntry>>();
	let nextLeadersSweep = 256;
	const numericTimers = new Map<number, WeakRef<TimerEntry>>();
	let nextNumericSweep = 256;
	const requests = new WeakMap<object, RequestState>();
	const pendingCheckpoints = new WeakMap<object, RequestState>();
	const emitStates: (RequestState | undefined)[] = [];
	const emitIds: number[] = [];
	let emitHead = 0;
	const afterQueue: (RequestState | undefined)[] = [];
	let afterHead = 0;
	let keys = 0;
	let timerPrototype: object | null = null;

	const stats = {
		checkpoints: 0,
		ticks: 0,
		tasks: 0,
		timerGroups: 0,
		checkPhases: 0,
		turns: 0,
		repeated: 0,
		lost: 0,
		parked: 0,
		stale: 0,
		watchdogs: 0,
	};

	function stateOf(request: object): RequestState {
		let state = requests.get(request);
		if (state === undefined) {
			state = {
				request,
				ticks: [],
				phase: null,
				budget: 0,
				inFrame: false,
				wanted: 0,
				wantedAt: 0,
				sentinel: null,
				queue: [],
				native: null,
				soon: false,
				watchdog: null,
				parked: null,
			};
			requests.set(request, state);
		}
		return state;
	}

	function clearCheckpoint(state: RequestState): void {
		if (typeof state.sentinel === "object" && state.sentinel !== null) {
			pendingCheckpoints.delete(state.sentinel);
		}
		state.sentinel = null;
		state.wanted = 0;
	}

	function cancelAtomicPhase(state: RequestState): boolean {
		const phase = state.phase;
		if (phase === null || !phase.atomic) return false;
		state.phase = null;
		let cancelled = false;
		for (let i = phase.index; i < phase.entries.length; i++) {
			const entry = phase.entries[i]!;
			if (entry.state === QUEUED || entry.state === PENDING) {
				entry.state = CANCELLED;
				cancelled = true;
			}
		}
		return cancelled;
	}

	function drainRemainingEntries(state: RequestState): Entry[] {
		const phase = state.phase;
		if (phase === null) return [];
		state.phase = null;
		return phase.entries.slice(phase.index);
	}

	function takeNextEntry(state: RequestState): Entry | undefined {
		const phase = state.phase;
		if (phase === null) return undefined;
		while (phase.index < phase.entries.length) {
			const candidate = phase.entries[phase.index++]!;
			if (candidate.state === QUEUED) {
				if (phase.index >= phase.entries.length) state.phase = null;
				return candidate;
			}
		}
		state.phase = null;
		return undefined;
	}

	function settleUnfinishedTask(state: RequestState, parkLeftover: boolean): void {
		const stale = state.inFrame;
		if (stale) {
			state.inFrame = false;
			stats.stale++;
		}
		const lost = state.wanted !== 0;
		if (lost) {
			clearCheckpoint(state);
			stats.lost++;
		}
		if (!lost && !stale) return;
		if (activeTask === state) activeTask = null;

		if (cancelAtomicPhase(state)) {
			const abandoned = state.parked ? [...state.parked.ticks, ...state.ticks] : state.ticks;
			state.ticks = [];
			state.parked = null;
			host.onAbandonTask?.(abandoned, true);
			host.onBlocked(state.request, true);
			return;
		}

		const pendingTicks = state.parked ? [...state.parked.ticks, ...state.ticks] : state.ticks;
		host.onAbandonTask?.(pendingTicks, false);
		host.onBlocked(state.request, false);

		if (!parkLeftover) return;
		const leftover = state.ticks.length > 0 || state.phase !== null;
		if (!leftover) return;
		stats.parked++;
		const parked = (state.parked ??= { ticks: [], tasks: [] });
		if (state.ticks.length > 0) {
			parked.ticks.push(...state.ticks);
			state.ticks = [];
		}
		if (state.phase !== null) {
			parked.tasks.push(...drainRemainingEntries(state));
		}
		watch(state);
	}

	function onTaskBoundary(currentState?: RequestState): void {
		host.onTaskStart?.();
		const prev = activeTask;
		if (prev !== null && prev !== currentState) {
			settleUnfinishedTask(prev, true);
			if (activeTask === prev) activeTask = null;
		}
	}

	function onTaskStart(state: RequestState): void {
		onTaskBoundary(state);
		settleUnfinishedTask(state, true);
	}

	function flushEmit(): void {
		const state = emitStates[emitHead];
		const id = emitIds[emitHead];
		emitStates[emitHead] = undefined;
		emitHead++;
		if (emitHead === emitStates.length) {
			emitStates.length = 0;
			emitIds.length = 0;
			emitHead = 0;
		}
		if (state !== undefined && state.wanted === id) {
			const promise = host.reject();
			state.sentinel = promise;
			if (typeof promise === "object" && promise !== null) {
				pendingCheckpoints.set(promise, state);
			}
		}
	}

	function flushAfter(): void {
		const state = afterQueue[afterHead];
		afterQueue[afterHead] = undefined;
		afterHead++;
		if (afterHead === afterQueue.length) {
			afterQueue.length = 0;
			afterHead = 0;
		}
		if (state !== undefined) afterCheckpoint(state);
	}

	// Reject from a microtask; rejecting inside `unhandledrejection` fires in the same pass.
	function requestCheckpoint(state: RequestState): void {
		const now = host.now();
		if (state.wanted !== 0) {
			if (state.wantedAt === now) return;
			stats.repeated++;
		}
		clearCheckpoint(state);
		const id = (state.wanted = ++generation);
		state.wantedAt = now;
		emitStates.push(state);
		emitIds.push(id);
		host.queueMicrotask(flushEmit);
		watch(state);
	}

	function watch(state: RequestState): void {
		if (activeTask !== null && activeTask !== state) {
			// Avoid caching a foreign I/O-context timer on `state.watchdog`.
			stats.watchdogs++;
			host.setTimeout(onDetachedWatchdog, 0, state);
			return;
		}
		if (state.watchdog !== null) return;
		stats.watchdogs++;
		state.watchdog = host.setTimeout(onWatchdog, 0, state);
	}

	function runWatchdog(state: RequestState): void {
		onTaskBoundary(state);
		settleUnfinishedTask(state, false);
		const parked = state.parked;
		state.parked = null;
		if (parked !== null) {
			if (state.ticks.length > 0) parked.ticks.push(...state.ticks);
			if (state.phase !== null) parked.tasks.push(...drainRemainingEntries(state));
			state.ticks = parked.ticks;
			state.phase = parked.tasks.length > 0 ? { entries: parked.tasks, atomic: false, index: 0 } : null;
		}
		if (state.ticks.length === 0 && state.phase === null) return;
		state.budget = 0;
		afterCheckpoint(state);
	}

	function onWatchdog(state: RequestState): void {
		state.watchdog = null;
		runWatchdog(state);
	}

	function onDetachedWatchdog(state: RequestState): void {
		runWatchdog(state);
	}

	// Defer work to a microtask so rejections handled a microtask later are not reported unhandled.
	function onCheckpoint(promise: unknown): void {
		if (typeof promise !== "object" || promise === null) return;
		const state = pendingCheckpoints.get(promise);
		if (state === undefined || promise !== state.sentinel) return;
		clearCheckpoint(state);
		stats.checkpoints++;
		afterQueue.push(state);
		host.queueMicrotask(flushAfter);
	}

	function afterCheckpoint(state: RequestState): void {
		// Built-in module loads drain microtasks synchronously; ignore mid-frame drains.
		if (state.inFrame) return;
		const prevActive = activeTask;
		activeTask = state;
		state.inFrame = true;
		try {
			if (state.ticks.length > 0) {
				runTicks(state);
			} else if (state.phase !== null) {
				runTask(state);
				runTicks(state);
			} else {
				const phase = nextPhase(state);
				if (phase !== undefined) runSoon(phase);
			}
		} finally {
			state.inFrame = false;
		}
		if (hasWork(state)) {
			requestCheckpoint(state);
		} else if (activeTask === state) {
			activeTask =
				prevActive !== null && prevActive !== state && (prevActive.inFrame || hasWork(prevActive))
					? prevActive
					: null;
		}
	}

	function hasWork(state: RequestState): boolean {
		return state.ticks.length > 0 || state.phase !== null || nextPhase(state) !== undefined;
	}

	function nextPhase(state: RequestState): RequestState | undefined {
		if (state.budget === 0) return undefined;
		return !state.soon && state.queue.length > 0 ? state : undefined;
	}

	function runSoon(state: RequestState): void {
		const phases = --state.budget;
		state.soon = true;
		stats.turns++;
		void host.turn().then(() => {
			state.soon = false;
			if (!state.inFrame && state.wanted === 0 && state.ticks.length === 0 && state.phase === null) {
				runCheckPhase(state, phases);
			}
		});
	}

	function runTicks(state: RequestState): void {
		if (state.ticks.length === 0) return;
		for (let index = 0; index < state.ticks.length; index++) {
			const tick = state.ticks[index]!;
			stats.ticks++;
			try {
				if (tick.args.length === 0) tick.run(tick.callback);
				else tick.run(tick.callback, ...tick.args);
			} catch (error) {
				host.reportError(error);
			}
		}
		state.ticks = [];
	}

	function runTask(state: RequestState): void {
		const entry = takeNextEntry(state);
		if (entry === undefined) return;
		entry.state = DONE;
		stats.tasks++;
		try {
			if (entry.run === null) call(entry);
			else entry.run(call, entry);
		} catch (error) {
			host.reportError(error);
		}
	}

	function startTasks(state: RequestState, entries: Entry[], phases: number, atomic: boolean): void {
		onTaskStart(state);
		state.phase = { entries, atomic, index: 0 };
		state.budget = phases;
		activeTask = state;
		state.inFrame = true;
		try {
			runTask(state);
			runTicks(state);
		} finally {
			state.inFrame = false;
		}
		if (hasWork(state)) {
			requestCheckpoint(state);
		} else if (activeTask === state) {
			activeTask = null;
		}
	}

	function nextTick(callback: unknown, ...args: unknown[]): void {
		if (!isCallback(callback)) {
			throw Object.assign(
				new TypeError(
					`The "callback" argument must be of type function. Received ${callback === null ? "null" : typeof callback}`
				),
				{ code: "ERR_INVALID_ARG_TYPE" }
			);
		}
		const request = host.currentRequest();
		if (request === undefined) {
			host.nextTick(callback, ...args);
			return;
		}
		const state = stateOf(request);
		state.ticks.push({ callback, args: args.length === 0 ? EMPTY_ARGS : args, run: host.snapshot() });
		if (!state.inFrame) requestCheckpoint(state);
	}

	function onTimeout(entry: TimerEntry): void {
		// Allow `DONE` so `timer.refresh()` after firing runs again.
		if (entry.state === CANCELLED || entry.state === QUEUED) return;
		forgetLeader(entry);
		forgetNumeric(entry);
		const group = entry.group;
		entry.group = null;
		const request = host.currentRequest();
		if (request === undefined) {
			const list = group ?? [entry];
			for (const member of list) {
				if (member.state !== PENDING && member.state !== DONE) continue;
				member.state = DONE;
				stats.tasks++;
				try {
					if (member.run === null) call(member);
					else member.run(call, member);
				} catch (error) {
					host.reportError(error);
				}
			}
			return;
		}
		const state = stateOf(request);
		if (group === null) {
			entry.state = QUEUED;
			startTasks(state, [entry], 2, false);
			return;
		}
		stats.timerGroups++;
		for (const member of group) {
			if (member.state === PENDING) member.state = QUEUED;
		}
		startTasks(state, group, 2, true);
	}

	function forgetLeader(entry: TimerEntry): void {
		if (entry.key !== 0 && leaders.get(entry.key)?.deref() === entry) leaders.delete(entry.key);
	}

	function forgetNumeric(entry: TimerEntry): void {
		if (entry.numericId !== undefined) {
			if (numericTimers.get(entry.numericId)?.deref() === entry) numericTimers.delete(entry.numericId);
			entry.numericId = undefined;
		}
	}

	function rememberNumeric(id: number, entry: TimerEntry): void {
		if (numericTimers.size >= nextNumericSweep) {
			for (const [key, reference] of numericTimers) {
				const candidate = reference.deref();
				if (candidate === undefined || (candidate.state !== PENDING && candidate.state !== QUEUED)) {
					numericTimers.delete(key);
				}
			}
			nextNumericSweep = Math.max(256, numericTimers.size * 2);
		}
		numericTimers.set(id, new WeakRef(entry));
	}

	function cancelTimerEntry(entry: TimerEntry): void {
		if (entry.state !== PENDING && entry.state !== QUEUED) return;
		const group = entry.state === PENDING ? entry.group : null;
		entry.state = CANCELLED;
		entry.group = null;
		forgetLeader(entry);
		forgetNumeric(entry);
		if (entry.replacement !== null) {
			host.clearTimeout(entry.replacement);
			entry.replacement = null;
		}
		if (group !== null) {
			const rest = group.filter((member) => member.state === PENDING);
			const head = rest[0];
			if (head !== undefined) {
				head.group = rest;
				head.replacement = host.setTimeout(onTimeout, head.delay, head);
			}
		}
	}

	function patchTimerPrototype(timer: object): void {
		const prototype: object | null = Object.getPrototypeOf(timer);
		if (prototype === null || prototype === timerPrototype) return;
		timerPrototype = prototype;
		if (!("_idleStart" in prototype)) {
			Object.defineProperty(prototype, "_idleStart", {
				configurable: true,
				enumerable: false,
				get(this: object): number | undefined {
					const entry = timerEntries.get(this);
					if (entry === undefined) return undefined;
					if (entry.key === 0) {
						keys += KEY_STEP;
						entry.key = keys;
						if (entry.state === PENDING) rememberLeader(entry);
					}
					return entry.key;
				},
				set(this: object, value: unknown) {
					const entry = timerEntries.get(this);
					if (entry === undefined || typeof value !== "number") return;
					const leader = leaders.get(value)?.deref();
					if (
						entry.state === PENDING &&
						entry.group === null &&
						leader !== undefined &&
						leader !== entry &&
						leader.state === PENDING &&
						leader.delay === entry.delay
					) {
						forgetLeader(entry);
						entry.key = value;
						entry.run = host.snapshot();
						(leader.group ??= [leader]).push(entry);
						host.clearTimeout(entry.timer);
						return;
					}
					if (entry.group === null) {
						forgetLeader(entry);
						entry.key = value;
					}
				},
			});
		}

		const proto = prototype as {
			close?: () => unknown;
			[Symbol.dispose]?: () => unknown;
			[Symbol.toPrimitive]?: (hint: string) => unknown;
		};
		const nativeClose = proto.close;
		if (typeof nativeClose === "function") {
			Object.defineProperty(prototype, "close", {
				configurable: true,
				enumerable: false,
				writable: true,
				value: function close(this: object) {
					const entry = timerEntries.get(this);
					if (entry !== undefined) cancelTimerEntry(entry);
					return Reflect.apply(nativeClose, this, []);
				},
			});
		}
		const nativeDispose = proto[Symbol.dispose];
		if (typeof nativeDispose === "function") {
			Object.defineProperty(prototype, Symbol.dispose, {
				configurable: true,
				enumerable: false,
				writable: true,
				value: function dispose(this: object) {
					const entry = timerEntries.get(this);
					if (entry !== undefined) cancelTimerEntry(entry);
					return Reflect.apply(nativeDispose, this, []);
				},
			});
		}
		const nativeToPrimitive = proto[Symbol.toPrimitive];
		if (typeof nativeToPrimitive === "function") {
			Object.defineProperty(prototype, Symbol.toPrimitive, {
				configurable: true,
				enumerable: false,
				writable: true,
				value: function toPrimitive(this: object, hint: string) {
					const id = Reflect.apply(nativeToPrimitive, this, [hint]);
					if (typeof id === "number") {
						const entry = timerEntries.get(this);
						if (entry !== undefined && (entry.state === PENDING || entry.state === QUEUED)) {
							entry.numericId = id;
							rememberNumeric(id, entry);
						}
					}
					return id;
				},
			});
		}
	}

	function rememberLeader(entry: TimerEntry): void {
		if (leaders.size >= nextLeadersSweep) {
			for (const [key, reference] of leaders) {
				const leader = reference.deref();
				if (leader === undefined || leader.state !== PENDING) leaders.delete(key);
			}
			nextLeadersSweep = Math.max(256, leaders.size * 2);
		}
		leaders.set(entry.key, new WeakRef(entry));
	}

	function setTimeout(callback: unknown, delay?: number, ...args: unknown[]): unknown {
		if (!isCallback(callback)) {
			return (host.setTimeout as (...args: unknown[]) => unknown)(callback, delay, ...args);
		}
		const entry: TimerEntry = {
			callback,
			args: args.length === 0 ? EMPTY_ARGS : args,
			self: undefined,
			run: null,
			state: PENDING,
			delay: delay === undefined ? 0 : +delay || 0,
			key: 0,
			numericId: undefined,
			group: null,
			replacement: null,
			timer: null,
		};
		const timer = host.setTimeout(onTimeout, delay, entry);
		entry.timer = timer;
		if (typeof timer === "object" && timer !== null) {
			entry.self = timer;
			timerEntries.set(timer, entry);
			patchTimerPrototype(timer);
		}
		return timer;
	}

	function clearTimeout(timer: unknown): void {
		const entry =
			typeof timer === "object" && timer !== null
				? timerEntries.get(timer)
				: typeof timer === "number"
					? numericTimers.get(timer)?.deref()
					: undefined;
		if (entry !== undefined) cancelTimerEntry(entry);
		host.clearTimeout(timer);
	}

	function onImmediate(state: RequestState): void {
		state.native = null;
		runCheckPhase(state, 1);
	}

	function runCheckPhase(state: RequestState, phases: number): void {
		const queue = state.queue;
		if (queue.length === 0) return;
		state.queue = [];
		if (state.native !== null) {
			const native = state.native;
			state.native = null;
			try {
				host.clearImmediate(native);
			} catch {
				// Armed in another request's I/O context; the queue is already drained.
			}
		}
		stats.checkPhases++;
		startTasks(state, queue, phases, false);
	}

	function setImmediate(callback: unknown, ...args: unknown[]): unknown {
		const request = host.currentRequest();
		if (request === undefined || !isCallback(callback)) {
			return (host.setImmediate as (...args: unknown[]) => unknown)(callback, ...args);
		}
		const state = stateOf(request);
		if (activeTask !== null && activeTask !== state) {
			// Avoid binding `state.native` to another request's I/O context.
			return (host.setImmediate as (...args: unknown[]) => unknown)(callback, ...args);
		}
		const immediate = new Immediate(callback, args.length === 0 ? EMPTY_ARGS : args, host.snapshot());
		state.queue.push(immediate);
		state.native ??= host.setImmediate(onImmediate, state);
		if (!state.inFrame && nextPhase(state) === state) requestCheckpoint(state);
		return immediate;
	}

	function clearImmediate(immediate: unknown): void {
		if (immediate instanceof Immediate) immediate[Symbol.dispose]();
		else host.clearImmediate(immediate);
	}

	const invalidArgType = (name: string, expected: string, actual: unknown) =>
		Object.assign(
			new TypeError(
				`The "${name}" argument must be of type ${expected}. Received ${actual === null ? "null" : typeof actual}`
			),
			{ code: "ERR_INVALID_ARG_TYPE" }
		);

	const isAbortSignal = (value: unknown): value is AbortSignal =>
		typeof value === "object" &&
		value !== null &&
		"aborted" in value &&
		typeof (value as { addEventListener?: unknown }).addEventListener === "function" &&
		typeof (value as { removeEventListener?: unknown }).removeEventListener === "function";

	const validatePromisifyOptions = (options: unknown): { signal?: AbortSignal; ref?: boolean } => {
		if (options === undefined) return {};
		if (options === null || typeof options !== "object" || Array.isArray(options)) {
			throw invalidArgType("options", "object", options);
		}
		const { signal, ref } = options as { signal?: unknown; ref?: unknown };
		if (ref !== undefined && typeof ref !== "boolean") {
			throw invalidArgType("options.ref", "boolean", ref);
		}
		if (signal !== undefined && !isAbortSignal(signal)) {
			throw invalidArgType("options.signal", "an instance of AbortSignal", signal);
		}
		return { signal, ref };
	};

	const abortError = (signal?: AbortSignal) =>
		Object.assign(new Error("The operation was aborted", { cause: signal?.reason }), {
			name: "AbortError",
			code: "ABORT_ERR",
		});

	// `util.promisify(setTimeout)` fallback (overridden with native `timers.setTimeout[PROMISIFY]` in `installEventLoop`).
	Object.defineProperty(setTimeout, PROMISIFY, {
		configurable: true,
		value: (delay?: unknown, value?: unknown, options?: unknown) => {
			if (delay !== undefined && typeof delay !== "number") {
				return Promise.reject(invalidArgType("delay", "number", delay));
			}
			let parsed: { signal?: AbortSignal; ref?: boolean };
			try {
				parsed = validatePromisifyOptions(options);
			} catch (error) {
				return Promise.reject(error);
			}
			const { signal, ref } = parsed;
			if (signal?.aborted) return Promise.reject(abortError(signal));
			return new Promise((resolve, reject) => {
				const onAbort = () => {
					clearTimeout(timer);
					reject(abortError(signal));
				};
				const timer = setTimeout(() => {
					signal?.removeEventListener("abort", onAbort);
					resolve(value);
				}, delay);
				if (ref === false && typeof timer === "object" && timer !== null && "unref" in timer) {
					const unref = (timer as { unref?: unknown }).unref;
					if (typeof unref === "function") unref.call(timer);
				}
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		},
	});

	// `node:timers/promises` and `util.promisify(setImmediate)`.
	Object.defineProperty(setImmediate, PROMISIFY, {
		value: (value?: unknown, options?: unknown) => {
			let parsed: { signal?: AbortSignal; ref?: boolean };
			try {
				parsed = validatePromisifyOptions(options);
			} catch (error) {
				return Promise.reject(error);
			}
			const { signal, ref } = parsed;
			if (signal?.aborted) return Promise.reject(abortError(signal));
			return new Promise((resolve, reject) => {
				const onAbort = () => {
					clearImmediate(immediate);
					reject(abortError(signal));
				};
				const immediate = setImmediate(() => {
					signal?.removeEventListener("abort", onAbort);
					resolve(value);
				});
				if (ref === false && immediate instanceof Immediate) {
					immediate.unref();
				}
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		},
	});

	return {
		nextTick,
		setTimeout,
		clearTimeout,
		setImmediate,
		clearImmediate,
		onCheckpoint,
		onTaskBoundary,
		stats,
	};
}

class MicrotaskCheckpoint {
	toString(): string {
		return "OpenNext microtask checkpoint (not an error)";
	}
}

// Non-symbol sentinel so accidental string coercion does not throw.
export const CHECKPOINT: object = Object.freeze(new MicrotaskCheckpoint());

export const EVENT_LOOP = Symbol.for("__opennext-event-loop__");

export function hasMicrotaskCheckpoint(): boolean {
	return (
		(globalThis as { Cloudflare?: { compatibilityFlags?: Record<string, boolean> } }).Cloudflare
			?.compatibilityFlags?.["unhandled_rejection_after_microtask_checkpoint"] === true
	);
}

export interface InstallOptions {
	currentRequest: () => object | undefined;
	onBlocked: (request?: object, stageCancelled?: boolean) => void;
}

type RejectionEvent = Event & { promise: Promise<unknown>; reason: unknown };

export function installEventLoop({ currentRequest, onBlocked }: InstallOptions): EventLoop {
	const nativeSetTimeout = timers.setTimeout as (...args: unknown[]) => unknown;
	const nativeClearTimeout = timers.clearTimeout as (timer: unknown) => void;
	const nativeSetImmediate = globalThis.setImmediate.bind(globalThis) as (...args: unknown[]) => unknown;
	const nativeClearImmediate = globalThis.clearImmediate.bind(globalThis) as (immediate: unknown) => void;
	const nativeQueueMicrotask = globalThis.queueMicrotask.bind(globalThis);
	const nativeNextTick = process.nextTick as (...args: unknown[]) => void;
	const reject = Promise.reject.bind(Promise) as (reason: unknown) => Promise<never>;
	const promiseThen = Promise.prototype.then;
	const noop = () => {};
	const NativeResponse = Response;

	let pendingSentinels = 0;

	// Pre-2025-09-15 compat dates expose a distinct `globalThis.process` and `node:process`.
	const processes = new Set<{ nextTick?: unknown }>([process, globalThis.process]);

	// Probes and resets Next.js's module-global `fast-set-immediate` capture on abandoned tasks.
	const probeNoop = () => {};
	const resetFastImmediatesSignal = Symbol("opennext-reset-fast-immediates");
	let probingNextTick = false;
	let probeHitWrapper = false;
	let resettingFastImmediates = false;
	let fastNextTickWrapper: Callback | null = null;
	let installedNextTick: Callback = noop;

	function resetFastImmediates(ticks: Tick[], discard: boolean): void {
		let patched: Callback | null = null;
		for (const target of processes) {
			if (target && isCallback(target.nextTick) && target.nextTick !== installedNextTick) {
				patched = target.nextTick;
				break;
			}
		}
		if (patched === null) return;

		probingNextTick = true;
		probeHitWrapper = false;
		try {
			patched(probeNoop);
		} catch {
			// Third-party nextTick wrapper rejected the probe.
		} finally {
			probingNextTick = false;
		}
		const activeCapture = probeHitWrapper;

		if (activeCapture && fastNextTickWrapper !== null) {
			try {
				fastNextTickWrapper(noop, null);
			} catch {
				// Ignore.
			}
		}

		if (fastNextTickWrapper !== null) {
			for (const tick of ticks) {
				if (tick.callback !== fastNextTickWrapper) continue;
				try {
					fastNextTickWrapper(noop, null);
				} catch {
					// Ignore.
				}
				if (!discard && isCallback(tick.args[0])) {
					tick.callback = tick.args[0];
					tick.args = Array.isArray(tick.args[1]) ? tick.args[1] : EMPTY_ARGS;
				}
			}
		}

		if (activeCapture) {
			resettingFastImmediates = true;
			try {
				patched(resetFastImmediatesSignal);
			} catch {
				// `bail()` clears `currentExecution` and throws an InvariantError.
			} finally {
				resettingFastImmediates = false;
			}
		}
	}

	const loop = createEventLoop({
		queueMicrotask: nativeQueueMicrotask,
		reject: () => {
			pendingSentinels++;
			return reject(CHECKPOINT);
		},
		nextTick: nativeNextTick,
		setTimeout: nativeSetTimeout,
		clearTimeout: nativeClearTimeout,
		setImmediate: nativeSetImmediate,
		clearImmediate: nativeClearImmediate,
		turn: () => new NativeResponse("0").arrayBuffer(),
		snapshot: () => AsyncLocalStorage.snapshot() as Snapshot,
		currentRequest,
		reportError: (error) => globalThis.reportError(error),
		onBlocked,
		onTaskStart: () => {
			pendingSentinels = 0;
		},
		onAbandonTask: resetFastImmediates,
		now: Date.now,
	});

	installedNextTick = function nextTick(callback: unknown, ...args: unknown[]): void {
		if (callback === resetFastImmediatesSignal) return;
		if (probingNextTick) {
			if (callback === probeNoop) return;
			if (isCallback(callback) && args[0] === probeNoop) {
				fastNextTickWrapper = callback;
				probeHitWrapper = true;
				return;
			}
		}
		if (args.length === 0) loop.nextTick(callback);
		else loop.nextTick(callback, ...args);
	};

	const installedSetImmediate = function setImmediate(callback: unknown, ...args: unknown[]): unknown {
		if (resettingFastImmediates) {
			const cancelled = new Immediate(noop, EMPTY_ARGS, null);
			cancelled[Symbol.dispose]();
			return cancelled;
		}
		return args.length === 0 ? loop.setImmediate(callback) : loop.setImmediate(callback, ...args);
	};
	const promisifyImmediate = Object.getOwnPropertyDescriptor(loop.setImmediate, PROMISIFY);
	if (promisifyImmediate) {
		Object.defineProperty(installedSetImmediate, PROMISIFY, promisifyImmediate);
	}
	const nativePromisifyTimeout = Object.getOwnPropertyDescriptor(timers.setTimeout, PROMISIFY);
	if (nativePromisifyTimeout) {
		Object.defineProperty(loop.setTimeout, PROMISIFY, nativePromisifyTimeout);
	}

	// `onunhandledrejection` runs ahead of all `addEventListener` listeners in workerd.
	let handling: unknown = null;

	const receiveRejection = (event: RejectionEvent | undefined): boolean => {
		if (!event || event.reason !== CHECKPOINT) return false;
		if (pendingSentinels > 0) pendingSentinels--;
		event.preventDefault();
		event.stopImmediatePropagation();
		// Mark handled via captured `Promise.prototype.then` so workerd does not retain the rejection.
		handling = event.promise;
		try {
			Reflect.apply(promiseThen, event.promise, [undefined, noop]);
		} finally {
			handling = null;
		}
		loop.onCheckpoint(event.promise);
		return true;
	};
	const receiveHandled = (event: RejectionEvent | undefined): boolean => {
		if (!event || event.promise !== handling) return false;
		event.stopImmediatePropagation();
		return true;
	};

	addEventListener("unhandledrejection", receiveRejection);
	addEventListener("rejectionhandled", receiveHandled);
	holdHandlerProperty("onunhandledrejection", receiveRejection, () => pendingSentinels > 0);
	holdHandlerProperty("onrejectionhandled", receiveHandled, () => handling !== null);

	for (const target of processes) {
		if (target) target.nextTick = installedNextTick;
	}

	const immediates = { setImmediate: installedSetImmediate, clearImmediate: loop.clearImmediate };
	Object.assign(globalThis, immediates);
	Object.assign(timers, immediates);

	Object.defineProperty(globalThis, EVENT_LOOP, { value: loop, configurable: true });
	return loop;
}

function holdHandlerProperty(
	name: string,
	receive: (event: RejectionEvent | undefined) => boolean,
	intercepting: () => boolean
): void {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
	if (descriptor !== undefined && !descriptor.configurable) return;

	let handler: unknown = (globalThis as Record<string, unknown>)[name] ?? null;
	const wrappers = new WeakMap<object, (event?: RejectionEvent) => unknown>();
	const handlers = new WeakMap<object, unknown>();
	const own = (event?: RejectionEvent): undefined => {
		receive(event);
		return undefined;
	};
	handlers.set(own, null);
	const wrap = (value: unknown) => {
		if (typeof value !== "function") return intercepting() ? own : value;
		let wrapper = wrappers.get(value);
		if (wrapper === undefined) {
			wrapper = function (this: unknown, ...args: [RejectionEvent?]) {
				return receive(args[0]) ? undefined : Reflect.apply(value, this, args);
			};
			wrappers.set(value, wrapper);
			handlers.set(wrapper, value);
		}
		return wrapper;
	};
	Object.defineProperty(globalThis, name, {
		configurable: false,
		enumerable: true,
		get: () => wrap(handler),
		set: (value: unknown) => {
			handler = typeof value === "function" && handlers.has(value) ? handlers.get(value) : value;
		},
	});
}
