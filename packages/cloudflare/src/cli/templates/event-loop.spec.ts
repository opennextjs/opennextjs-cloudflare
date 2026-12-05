import { promisify } from "node:util";

import { describe, expect, it, vi } from "vitest";

import { CHECKPOINT, createEventLoop, type EventLoopHost, Immediate } from "./event-loop.js";

// Runs on Node.js. A tick queued from a microtask runs once the microtask queue is empty, which is
// what workerd reports with `unhandledrejection`. The behaviour on workerd is covered by
// `event-loop-workerd.spec.ts`.
function createHost({
	reportCheckpoints = true,
	outsideRequest = false,
	getRequest,
}: {
	reportCheckpoints?: boolean | (() => boolean);
	outsideRequest?: boolean;
	getRequest?: () => object | undefined;
} = {}) {
	const defaultRequest = outsideRequest ? undefined : {};
	let nextId = 1;
	// A class of its own per loop: the loop defines `_idleStart` and cancellation hooks on the prototype.
	class Timeout {
		readonly numId = nextId++;
		#callback: (arg: unknown) => void;
		#delay: number | undefined;
		#arg: unknown;
		id: ReturnType<typeof setTimeout>;
		constructor(callback: (arg: unknown) => void, delay: number | undefined, arg: unknown) {
			this.#callback = callback;
			this.#delay = delay;
			this.#arg = arg;
			this.id = setTimeout(callback, delay, arg);
		}
		close() {
			clearTimeout(this.id);
			return this;
		}
		refresh() {
			clearTimeout(this.id);
			this.id = setTimeout(this.#callback, this.#delay, this.#arg);
			return this;
		}
		[Symbol.dispose]() {
			this.close();
		}
		[Symbol.toPrimitive]() {
			return this.numId;
		}
	}
	const timersById = new Map<number, Timeout>();
	const onBlocked = vi.fn();
	const nextTick = vi.fn((callback: (...args: unknown[]) => void, ...args: unknown[]) =>
		process.nextTick(callback, ...args)
	);
	const host: EventLoopHost = {
		queueMicrotask,
		reject: () => {
			const promise = {};
			const shouldReport = typeof reportCheckpoints === "function" ? reportCheckpoints() : reportCheckpoints;
			if (shouldReport) process.nextTick(() => loop.onCheckpoint(promise));
			return promise;
		},
		nextTick,
		setTimeout: (callback, delay, arg) => {
			const timer = new Timeout(callback as (arg: unknown) => void, delay, arg);
			timersById.set(timer.numId, timer);
			return timer;
		},
		clearTimeout: (timer) => {
			if (timer instanceof Timeout) {
				clearTimeout(timer.id);
				timersById.delete(timer.numId);
			} else if (typeof timer === "number") {
				const found = timersById.get(timer);
				if (found) {
					clearTimeout(found.id);
					timersById.delete(timer);
				}
			}
		},
		setImmediate: (callback, arg) => setImmediate(callback, arg),
		clearImmediate: (immediate) => clearImmediate(immediate as ReturnType<typeof setImmediate>),
		turn: () => new Promise((resolve) => setImmediate(resolve)),
		snapshot:
			() =>
			(fn, ...args) =>
				fn(...args),
		currentRequest: () => (getRequest ? getRequest() : defaultRequest),
		reportError: (error) => {
			throw error;
		},
		onBlocked,
		now: Date.now,
	};
	const loop = createEventLoop(host);
	return { loop, onBlocked, nextTick };
}

type Loop = ReturnType<typeof createHost>["loop"];

/** Schedules timers the way `createAtomicTimerGroup` of Next.js does. */
function timerGroup(loop: Loop, callbacks: Array<() => void>) {
	let idleStart: number | undefined;
	return callbacks.map((callback) => {
		const timer = loop.setTimeout(callback, 0) as { _idleStart: number };
		if (idleStart === undefined) idleStart = timer._idleStart;
		else timer._idleStart = idleStart;
		return timer;
	});
}

async function promiseChain(hops: number) {
	for (let i = 0; i < hops; i++) await null;
}

describe("createEventLoop", () => {
	it("runs a timer group one callback after the other, each followed by its ticks and microtasks", async () => {
		const { loop } = createHost();
		const log: string[] = [];
		const done = Promise.withResolvers<void>();

		timerGroup(loop, [
			() => {
				log.push("timer 1");
				void promiseChain(100).then(() => {
					log.push("100 hops");
					queueMicrotask(() => loop.nextTick(() => log.push("tick queued by a microtask")));
				});
			},
			() => log.push("timer 2"),
			() => {
				log.push("timer 3");
				done.resolve();
			},
		]);
		await done.promise;

		expect(log).toEqual(["timer 1", "100 hops", "tick queued by a microtask", "timer 2", "timer 3"]);
		expect(loop.stats.timerGroups).toBe(1);
	});

	it("keeps the rest of a group together when its first timer is cleared", async () => {
		const { loop } = createHost();
		const log: string[] = [];
		const done = Promise.withResolvers<void>();

		const [first] = timerGroup(loop, [
			() => log.push("timer 1"),
			() => {
				log.push("timer 2");
				void promiseChain(10).then(() => log.push("10 hops"));
			},
			() => {
				log.push("timer 3");
				done.resolve();
			},
		]);
		loop.clearTimeout(first);
		await done.promise;

		expect(log).toEqual(["timer 2", "10 hops", "timer 3"]);
	});

	it("runs the immediates queued by a task after it, in one check phase", async () => {
		const { loop } = createHost();
		const log: string[] = [];
		const done = Promise.withResolvers<void>();

		loop.setTimeout(() => {
			loop.setImmediate(() => {
				log.push("immediate 1");
				loop.setImmediate(() => {
					log.push("immediate 3 (next check phase)");
					done.resolve();
				});
			});
			loop.setImmediate(() => log.push("immediate 2"));
			log.push("timer");
		}, 0);
		await done.promise;

		expect(log).toEqual(["timer", "immediate 1", "immediate 2", "immediate 3 (next check phase)"]);
	});

	it("skips cleared immediates and supports the Immediate API", async () => {
		const { loop } = createHost();
		const log: string[] = [];
		const done = Promise.withResolvers<void>();

		loop.setTimeout(() => {
			const cleared = loop.setImmediate(() => log.push("cleared"));
			const disposed = loop.setImmediate(() => log.push("disposed")) as Immediate;
			const kept = loop.setImmediate(() => {
				log.push("kept");
				done.resolve();
			}) as Immediate;
			loop.clearImmediate(cleared);
			disposed[Symbol.dispose]();
			expect(kept.unref().hasRef()).toBe(false);
			expect(kept.ref().hasRef()).toBe(true);
		}, 0);
		await done.promise;

		expect(log).toEqual(["kept"]);
	});

	it("resolves the promisified setImmediate and rejects it when aborted", async () => {
		const { loop } = createHost();
		const promisified = (loop.setImmediate as unknown as Record<symbol, unknown>)[
			Symbol.for("nodejs.util.promisify.custom")
		] as (value: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;

		await expect(promisified("value")).resolves.toBe("value");
		await expect(promisified("value", { signal: AbortSignal.abort() })).rejects.toMatchObject({
			name: "AbortError",
		});
		const controller = new AbortController();
		const pending = promisified("value", { signal: controller.signal });
		controller.abort();
		await expect(pending).rejects.toMatchObject({ code: "ABORT_ERR" });
	});

	it("uses the nextTick of the runtime outside of a request", async () => {
		const { loop, nextTick } = createHost({ outsideRequest: true });
		const ran = Promise.withResolvers<unknown[]>();

		loop.nextTick((...args: unknown[]) => ran.resolve(args), 1, 2);

		expect(await ran.promise).toEqual([1, 2]);
		expect(nextTick).toHaveBeenCalledOnce();
	});

	it("rejects a callback that is not a function, like Node.js", () => {
		const { loop } = createHost();

		expect(() => loop.nextTick(undefined)).toThrow(
			expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" })
		);
	});

	it("resumes non-group work from a timer and reports it when the runtime does not report a checkpoint", async () => {
		const { loop, onBlocked } = createHost({ reportCheckpoints: false });
		const log: string[] = [];
		const done = Promise.withResolvers<void>();

		loop.nextTick(() => {
			log.push("tick 1");
			loop.nextTick(() => {
				log.push("tick 2");
				done.resolve();
			});
		});
		await done.promise;

		expect(log).toEqual(["tick 1", "tick 2"]);
		expect(onBlocked).toHaveBeenCalledWith(expect.any(Object), false);
		expect(loop.stats.lost).toBeGreaterThan(0);
	});

	it.each(["delivered", "lost"])(
		"keeps grouped stages ahead of unrelated host work when the first checkpoint is %s",
		async (checkpoint) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			try {
				let checkpointAttempts = 0;
				const { loop, onBlocked } = createHost({
					reportCheckpoints: () => checkpoint === "delivered" || ++checkpointAttempts > 1,
				});
				const order: string[] = [];

				timerGroup(loop, [
					() => {
						order.push("first stage");
						// A separate host task can run once the stage group yields.
						setTimeout(() => order.push("unrelated task"), 0);
					},
					() => order.push("second stage"),
				]);
				await vi.runAllTimersAsync();

				const safeOrders = [["first stage", "second stage", "unrelated task"]];
				// If the group cannot continue safely, leaving the next stage unrun also keeps it isolated.
				if (checkpoint === "lost") {
					safeOrders.push(["first stage", "unrelated task"]);
					expect(onBlocked).toHaveBeenCalledWith(expect.any(Object), true);
				} else {
					expect(onBlocked).not.toHaveBeenCalled();
				}
				expect(safeOrders, order.join(" → ")).toContainEqual(order);
			} finally {
				vi.useRealTimers();
			}
		}
	);

	it("cancels remaining timer-group stages when an immediate starts a task before a lost checkpoint", async () => {
		const { loop, onBlocked } = createHost({ reportCheckpoints: false });
		const log: string[] = [];
		const done = Promise.withResolvers<void>();

		timerGroup(loop, [
			() => {
				// What the group leader of Next.js does first: its native immediate runs before the watchdog.
				loop.setImmediate(() => {
					log.push("immediate");
					done.resolve();
				});
				queueMicrotask(() => loop.nextTick(() => log.push("abandoned tick")));
				log.push("timer 1");
			},
			() => log.push("timer 2"),
			() => log.push("timer 3"),
		]);
		await done.promise;
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(log).toEqual(["timer 1", "immediate"]);
		expect(onBlocked).toHaveBeenCalledWith(expect.any(Object), true);
		expect(loop.stats.lost).toBeGreaterThan(0);
	});

	it("parks non-group leftover ticks when an immediate starts a task before a lost checkpoint", async () => {
		const { loop, onBlocked } = createHost({ reportCheckpoints: false });
		const log: string[] = [];
		const done = Promise.withResolvers<void>();

		loop.setTimeout(() => {
			loop.setImmediate(() => log.push("immediate"));
			queueMicrotask(() =>
				loop.nextTick(() => {
					log.push("tick");
					done.resolve();
				})
			);
			log.push("timer");
		}, 0);
		await done.promise;

		expect(log).toEqual(["timer", "immediate", "tick"]);
		expect(onBlocked).toHaveBeenCalledWith(expect.any(Object), false);
		expect(loop.stats.parked).toBeGreaterThan(0);
	});

	it("rejects with a reason that turns into a string", () => {
		expect(String(CHECKPOINT)).toBe("OpenNext microtask checkpoint (not an error)");
		expect(`${CHECKPOINT}`).toBe(String(CHECKPOINT));
		expect(Object.isFrozen(CHECKPOINT)).toBe(true);
	});

	it("isolates a request whose checkpoint was lost from another request's checkpoint and check phase", async () => {
		const reqA = { id: "A" };
		const reqB = { id: "B" };
		let current: object | undefined = reqA;
		let rejectCalls = 0;
		const { loop, onBlocked } = createHost({
			getRequest: () => current,
			// Swallow Request A's checkpoint (1st reject call); report Request B's checkpoints (2nd+).
			reportCheckpoints: () => ++rejectCalls > 1,
		});
		const log: string[] = [];
		const doneBTick = Promise.withResolvers<void>();
		const doneBImm = Promise.withResolvers<void>();
		const doneA = Promise.withResolvers<void>();

		// Request A queues a tick whose checkpoint is swallowed; its watchdog is armed.
		current = reqA;
		loop.nextTick(() => {
			log.push("A tick");
			doneA.resolve();
		});

		// Request B queues a tick in the same task whose checkpoint IS reported:
		// B's checkpoint must run only B's tick, never A's leftover tick.
		current = reqB;
		loop.nextTick(() => {
			log.push("B tick");
			doneBTick.resolve();
		});

		await doneBTick.promise;
		expect(log).toEqual(["B tick"]);
		expect(onBlocked).not.toHaveBeenCalled();

		// Wait for A's watchdog, then verify B's check phase still runs on a turn
		// while another request has a pending lost checkpoint.
		await doneA.promise;
		expect(onBlocked).toHaveBeenCalledTimes(1);

		const doneA2 = Promise.withResolvers<void>();
		rejectCalls = 0; // Swallow the next reject (reqA2), report reqB's checkpoints after.
		const reqA2 = { id: "A2" };
		current = reqB;
		loop.setTimeout(() => {
			current = reqA2;
			loop.nextTick(() => {
				log.push("A2 tick");
				doneA2.resolve();
			});
			current = reqB;
			loop.setImmediate(() => {
				log.push("B immediate");
				doneBImm.resolve();
			});
		}, 0);

		await doneBImm.promise;
		// B's check phase ran on a turn before A2's watchdog timer fired.
		expect(log).toEqual(["B tick", "A tick", "B immediate"]);
		expect(loop.stats.turns).toBeGreaterThan(0);

		await doneA2.promise;
		expect(log).toEqual(["B tick", "A tick", "B immediate", "A2 tick"]);
		expect(onBlocked).toHaveBeenCalledTimes(2);
	});

	it("reports a lost checkpoint when only a check phase was pending", async () => {
		const { loop, onBlocked } = createHost({ reportCheckpoints: false });
		const done = Promise.withResolvers<void>();

		loop.setTimeout(() => {
			loop.setImmediate(() => done.resolve());
		}, 0);
		await done.promise;

		expect(onBlocked).toHaveBeenCalled();
		expect(loop.stats.lost).toBeGreaterThan(0);
	});

	it("keeps timer groups intact when cancelled via close(), Symbol.dispose, or numeric id", async () => {
		const { loop } = createHost();

		for (const cancel of [
			(t: unknown) => (t as { close(): void }).close(),
			(t: unknown) => (t as { [Symbol.dispose](): void })[Symbol.dispose](),
			(t: unknown) => loop.clearTimeout(Number(t)),
		]) {
			const log: string[] = [];
			const done = Promise.withResolvers<void>();
			const [leader, follower] = timerGroup(loop, [
				() => log.push("L"),
				() => log.push("F1"),
				() => {
					log.push("F2");
					done.resolve();
				},
			]);
			cancel(leader);
			cancel(follower);
			await done.promise;
			expect(log).toEqual(["F2"]);
		}
	});

	it("runs a timer again when refresh() is called after it fired", async () => {
		const { loop } = createHost();
		let runs = 0;
		const done = Promise.withResolvers<void>();

		const timer = loop.setTimeout(() => {
			runs++;
			if (runs === 1) (timer as { refresh(): void }).refresh();
			else done.resolve();
		}, 0);
		await done.promise;

		expect(runs).toBe(2);
	});

	it("supports util.promisify(setTimeout) and rejects invalid options before scheduling", async () => {
		const { loop } = createHost();
		const sleep = promisify(loop.setTimeout as unknown as typeof globalThis.setTimeout);

		expect(await sleep(1, "finished")).toBe("finished");

		const controller = new AbortController();
		const pending = sleep(1000, "never", { signal: controller.signal });
		controller.abort(new Error("stop"));
		await expect(pending).rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR" });

		// Duck-typed AbortSignal wrapper forwarding to a real AbortController cancels with ABORT_ERR.
		const wrappedController = new AbortController();
		const wrappedSignal = {
			get aborted() {
				return wrappedController.signal.aborted;
			},
			get reason() {
				return wrappedController.signal.reason;
			},
			addEventListener: (...args: Parameters<AbortSignal["addEventListener"]>) =>
				wrappedController.signal.addEventListener(...args),
			removeEventListener: (...args: Parameters<AbortSignal["removeEventListener"]>) =>
				wrappedController.signal.removeEventListener(...args),
		};
		const wrappedPending = sleep(1000, "never", { signal: wrappedSignal as AbortSignal });
		wrappedController.abort(new Error("wrapped"));
		await expect(wrappedPending).rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR" });

		const tasksBefore = loop.stats.tasks;
		await expect(sleep(1, "bad", { signal: {} as AbortSignal })).rejects.toMatchObject({
			name: "TypeError",
			code: "ERR_INVALID_ARG_TYPE",
		});
		await expect(sleep("1" as unknown as number, "bad")).rejects.toMatchObject({
			name: "TypeError",
			code: "ERR_INVALID_ARG_TYPE",
		});
		await expect(sleep(1, "bad", [] as unknown as { signal?: AbortSignal })).rejects.toMatchObject({
			name: "TypeError",
			code: "ERR_INVALID_ARG_TYPE",
		});
		await expect(sleep(1, "bad", null as unknown as { signal?: AbortSignal })).rejects.toMatchObject({
			name: "TypeError",
			code: "ERR_INVALID_ARG_TYPE",
		});
		await expect(sleep(1, "bad", { ref: "yes" as unknown as boolean })).rejects.toMatchObject({
			name: "TypeError",
			code: "ERR_INVALID_ARG_TYPE",
		});
		await new Promise((resolve) => setTimeout(resolve, 15));
		expect(loop.stats.tasks).toBe(tasksBefore);
	});
});
