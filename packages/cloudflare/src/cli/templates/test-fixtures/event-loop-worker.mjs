// A Worker that runs the scheduling code of Next.js on the event loop that `init.js` installs.
// The functions below reproduce what Next.js 16.2 to 16.5 compile into the server:
// - `createAtomicTimerGroup`: next/src/server/app-render/app-render-scheduling.ts (16.5.0);
// - the early immediates of `fast-set-immediate.external.ts`, which wait for
//   `queueMicrotask(() => process.nextTick(callback))`;
// - the body window of a route handler: next/src/server/route-modules/app-route/module.ts (16.5.0).
// Evaluated first, like code of the app that a custom Worker imports before `init.js`.
import { seenBeforeInit } from "./event-loop-before-init.mjs";

import { runWithCloudflareRequestContext } from "../init.js";

const loop = globalThis[Symbol.for("__opennext-event-loop__")];
// The server bundle takes `setTimeout` and `clearTimeout` from the loop, see `bundle-server.ts`.
const setTimeout = loop?.setTimeout ?? globalThis.setTimeout;
const clearTimeout = loop?.clearTimeout ?? globalThis.clearTimeout;

function createAtomicTimerGroup(warnings) {
	let firstTimerIdleStart = null;
	let didFirstTimerRun = false;
	let didImmediateRun = false;
	const runFirst = (callback) => {
		didFirstTimerRun = true;
		setImmediate(() => (didImmediateRun = true));
		callback();
	};
	const runSubsequent = (callback) => {
		if (didImmediateRun) warnings.push("an immediate ran between two timers of the group");
		callback();
	};
	return (callback) => {
		const timer = setTimeout(
			didFirstTimerRun || firstTimerIdleStart !== null ? runSubsequent : runFirst,
			0,
			callback
		);
		if (typeof timer._idleStart !== "number") {
			warnings.push("no _idleStart");
		} else if (firstTimerIdleStart === null) {
			firstTimerIdleStart = timer._idleStart;
		} else {
			timer._idleStart = firstTimerIdleStart;
		}
		return timer;
	};
}

/** Like `runInSequentialTasks`: every task in its own timer of one group, then a final one. */
function runInSequentialTasks(tasks, warnings) {
	return new Promise((resolve) => {
		const schedule = createAtomicTimerGroup(warnings);
		for (const task of tasks) schedule(task);
		schedule(resolve);
	});
}

/** Work the render can do on its own: ticks and promise reactions, a few levels deep. */
function ownWork(log, levels) {
	return new Promise((resolve) => {
		const level = async (depth) => {
			if (depth > levels) return resolve();
			for (let i = 0; i < 50; i++) await null;
			queueMicrotask(() =>
				process.nextTick(() => {
					log.push(`own work ${depth}`);
					void level(depth + 1);
				})
			);
		};
		void level(1);
	});
}

/** Runs the early immediates once the microtask queue is empty, like `fast-set-immediate`. */
function afterMicrotasks(callback) {
	queueMicrotask(() => process.nextTick(callback));
}

async function stages(env) {
	const log = [];
	const warnings = [];
	await runInSequentialTasks(
		[
			() => {
				log.push("task 1");
				// External I/O started in the first stage must not be seen before the last.
				void env.BACKEND.fetch("http://backend/").then(() => log.push("external result"));
				void ownWork(log, 4).then(() => log.push("own work done"));
				// On Node.js the check phase follows the timers phase, ahead of I/O.
				setImmediate(() => log.push("immediate of task 1"));
			},
			() => log.push("task 2"),
			() => log.push("task 3"),
		],
		warnings
	);
	log.push("stages done");
	await new Promise((resolve) => globalThis.setTimeout(resolve, 20));
	return { log, warnings };
}

/** The same stages as native timers of their own: the result of the binding comes in between. */
async function nativeTimers(env) {
	const log = [];
	void env.BACKEND.fetch("http://backend/").then(() => log.push("external result"));
	for (let i = 1; i <= 20; i++) {
		await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
		log.push(`timer ${i}`);
	}
	return { log };
}

async function ticks() {
	const log = [];
	await new Promise((resolve) =>
		setTimeout(() => {
			process.nextTick(() => log.push("tick A"));
			void Promise.resolve().then(() => log.push("promise B"));
			queueMicrotask(() => log.push("microtask C"));
			process.nextTick(() => log.push("tick D"));
			void Promise.resolve().then(() => {
				process.nextTick(() => log.push("tick E (queued by a promise reaction)"));
				void Promise.resolve().then(() => log.push("promise F"));
				queueMicrotask(() => log.push("microtask G"));
			});
			setImmediate(resolve);
		}, 0)
	);
	return { log };
}

async function earlyImmediates() {
	const log = [];
	await new Promise((resolve) =>
		setTimeout(() => {
			let hops = 0;
			const chain = () => (++hops < 1000 ? Promise.resolve().then(chain) : log.push("1000 promise hops"));
			void chain();
			afterMicrotasks(() => log.push("after microtasks"));
			setImmediate(resolve);
		}, 0)
	);
	return { log };
}

/** A route handler: its body is read before the deadline, the result of the binding after it. */
async function bodyWindow(env) {
	const log = [];
	await new Promise((resolve) =>
		setTimeout(() => {
			void env.BACKEND.fetch("http://backend/").then(() => log.push("external result"));
			void new Response("static body").arrayBuffer().then(() => log.push("body read"));
			setImmediate(() => {
				log.push("deadline");
				resolve();
			});
		}, 0)
	);
	await new Promise((resolve) => globalThis.setTimeout(resolve, 20));
	return { log };
}

/** Module-scope promise resolved inside member 1 while a built-in load drains microtasks synchronously. */
let drainGate = null;
async function crossRequestDrainWaiter() {
	drainGate = Promise.withResolvers();
	const log = [];
	await drainGate.promise;
	await new Promise((resolve) =>
		process.nextTick(() => {
			log.push("waiter tick ran");
			resolve();
		})
	);
	return { log };
}

async function crossRequestDrainSetter(env) {
	while (!drainGate) await new Promise((resolve) => globalThis.setTimeout(resolve, 2));
	const gate = drainGate;
	drainGate = null;
	const log = [];
	const warnings = [];
	await runInSequentialTasks(
		[
			() => {
				log.push("task 1");
				void env.BACKEND.fetch("http://backend/").then(() => log.push("external result"));
				process.nextTick(() => log.push("setter tick 1"));
				gate.resolve();
				// First load of a built-in module drains microtasks synchronously inside member 1.
				process.getBuiltinModule("node:punycode");
				setImmediate(() => log.push("setter immediate"));
			},
			() => log.push("task 2"),
			() => log.push("task 3"),
		],
		warnings
	);
	log.push("stages done");
	await new Promise((resolve) => globalThis.setTimeout(resolve, 20));
	return { log, warnings };
}

/** Request Y queues an immediate inside X's loop task, X ends, then Y runs its own immediates. */
let immediateGate = null;
async function crossRequestImmediateWaiter() {
	immediateGate = Promise.withResolvers();
	const log = [];
	const rejections = [];
	const onRej = (event) => rejections.push(String(event.reason));
	addEventListener("unhandledrejection", onRej);
	try {
		await immediateGate.promise;
		setImmediate(() => {});
		await new Promise((resolve) => globalThis.setTimeout(resolve, 30));
		await new Promise((resolve) =>
			setTimeout(() => {
				log.push("y timer");
				setImmediate(() => {
					log.push("y immediate after x ended");
					resolve();
				});
			}, 0)
		);
		await new Promise((resolve) => globalThis.setTimeout(resolve, 10));
		return { log, rejections };
	} finally {
		removeEventListener("unhandledrejection", onRej);
	}
}

async function crossRequestImmediateSetter() {
	while (!immediateGate) await new Promise((resolve) => globalThis.setTimeout(resolve, 2));
	const gate = immediateGate;
	immediateGate = null;
	await runInSequentialTasks(
		[
			() => {
				gate.resolve();
			},
			() => {},
		],
		[]
	);
	return { log: ["setter done"] };
}

/** Verifies handler property read-back, save/restore unwrapping, non-configurability, and `Promise.prototype.then` isolation. */
async function handlerPropertyHardening(env) {
	const results = {};
	results.initialNull =
		globalThis.onunhandledrejection === null && globalThis.onrejectionhandled === null;

	const seenByDefault = [];
	globalThis.onunhandledrejection ??= (event) => {
		if (event) seenByDefault.push(String(event.reason));
	};
	try {
		globalThis.onunhandledrejection();
		results.bareCallThrew = false;
	} catch {
		results.bareCallThrew = true;
	}

	const stageResult = await stages(env);
	const appRej = Promise.reject("app-err-1");
	await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
	appRej.catch(() => {});
	results.seenByDefault = seenByDefault;
	results.stagesOk = stageResult.warnings.length === 0;

	// Repeated save / replace / restore cycles must not stack wrappers or overflow the stack.
	const baseSeen = [];
	const baseHandler = (event) => baseSeen.push(String(event.reason));
	globalThis.onunhandledrejection = baseHandler;
	for (let i = 0; i < 10_000; i++) {
		const saved = globalThis.onunhandledrejection;
		globalThis.onunhandledrejection = () => {};
		globalThis.onunhandledrejection = saved;
	}
	const appRej2 = Promise.reject("app-err-2");
	await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
	appRej2.catch(() => {});
	results.afterSaveRestore = baseSeen;
	globalThis.onunhandledrejection = null;

	// Accessor is non-configurable so delete / redefine cannot silently disable checkpoints.
	try {
		delete globalThis.onunhandledrejection;
		results.deleteThrew = false;
	} catch (error) {
		results.deleteThrew = error instanceof TypeError;
	}
	try {
		Object.defineProperty(globalThis, "onunhandledrejection", { value: () => {} });
		results.defineThrew = false;
	} catch (error) {
		results.defineThrew = error instanceof TypeError;
	}

	// Patching `Promise.prototype.then` must not observe checkpoint sentinel rejections.
	const origThen = Promise.prototype.then;
	let sawCheckpointInThen = false;
	Promise.prototype.then = function (onFulfilled, onRejected) {
		const wrappedRejected =
			typeof onRejected === "function"
				? (reason) => {
						if (String(reason).includes("OpenNext microtask checkpoint")) sawCheckpointInThen = true;
						return onRejected(reason);
					}
				: onRejected;
		return origThen.call(this, onFulfilled, wrappedRejected);
	};
	try {
		await stages(env);
	} finally {
		Promise.prototype.then = origThen;
	}
	results.sawCheckpointInThen = sawCheckpointInThen;
	return results;
}

/** Verifies `close()`, `Symbol.dispose`, `clearTimeout(+t)` on timer groups, and `refresh()` after firing. */
async function timerSemantics() {
	const results = {};
	for (const [name, cancel] of [
		["close", (t) => t.close()],
		["dispose", (t) => t[Symbol.dispose]()],
		["numeric", (t) => clearTimeout(+t)],
	]) {
		const log = [];
		const warnings = [];
		await new Promise((resolve) => {
			const schedule = createAtomicTimerGroup(warnings);
			const leader = schedule(() => log.push("L"));
			const f1 = schedule(() => log.push("F1"));
			schedule(() => {
				log.push("F2");
				resolve();
			});
			cancel(leader);
			cancel(f1);
		});
		results[name] = log;
	}

	let runs = 0;
	await new Promise((resolve) => {
		const timer = setTimeout(() => {
			runs++;
			if (runs === 1) timer.refresh();
			else resolve();
		}, 0);
	});
	results.refreshRuns = runs;
	const { promisify } = await import("node:util");
	const sleep = promisify(setTimeout);
	results.promisifiedTimeout = await sleep(1, "finished");
	const ac = new AbortController();
	const signalWrapper = {
		get aborted() {
			return ac.signal.aborted;
		},
		get reason() {
			return ac.signal.reason;
		},
		addEventListener: (...args) => ac.signal.addEventListener(...args),
		removeEventListener: (...args) => ac.signal.removeEventListener(...args),
	};
	const wrappedSleep = sleep(1000, "never", { signal: signalWrapper }).then(
		() => "resolved",
		(err) => err.code
	);
	ac.abort("bye");
	results.promisifiedTimeoutErrors = {
		wrappedAbort: await wrappedSleep,
		stringDelay: await sleep("1", "bad").then(
			() => "resolved",
			(err) => err.code
		),
		arrayOptions: await sleep(1, "bad", []).then(
			() => "resolved",
			(err) => err.code
		),
		invalidSignal: await sleep(1, "bad", { signal: {} }).then(
			() => "resolved",
			(err) => err.code
		),
	};
	return results;
}

/** The app's own rejection handlers never see the rejections of the loop. */
async function isolation(env) {
	const seen = [];
	const listener = (event) => seen.push(`listener: ${String(event.reason)}`);
	const handled = (event) => seen.push(`rejectionhandled: ${String(event.reason)}`);
	addEventListener("unhandledrejection", listener);
	addEventListener("rejectionhandled", handled);
	// A handler that throws stops the listeners after it: it must not get the loop's rejections.
	globalThis.onunhandledrejection = (event) => {
		seen.push(`throwing onunhandledrejection: ${String(event.reason)}`);
		throw new Error("the app's handler throws");
	};
	try {
		const result = await stages(env);
		globalThis.onunhandledrejection = (event) => seen.push(`onunhandledrejection: ${String(event.reason)}`);
		const rejected = Promise.reject("app rejection");
		await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
		rejected.catch(() => {});
		await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
		return { ...result, seen };
	} finally {
		removeEventListener("unhandledrejection", listener);
		removeEventListener("rejectionhandled", handled);
		globalThis.onunhandledrejection = null;
	}
}

/** A listener added before `init.js` that stops the event does not stop the loop. */
async function listenerBeforeInit(env) {
	seenBeforeInit.length = 0;
	globalThis.__stopRejections = true;
	try {
		const result = await stages(env);
		const rejected = Promise.reject("app rejection");
		await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
		rejected.catch(() => {});
		return { ...result, seen: [...seenBeforeInit] };
	} finally {
		globalThis.__stopRejections = false;
	}
}

/** Error trackers keep the handler they replace and call it (`@sentry/utils`). */
async function chainedHandlers(env) {
	const seen = [];
	globalThis.onunhandledrejection = (event) => seen.push(`first handler: ${String(event.reason)}`);
	const previous = globalThis.onunhandledrejection;
	globalThis.onunhandledrejection = function (event) {
		seen.push(`second handler: ${String(event.reason)}`);
		if (seen.length > 10) throw new Error("the handlers call each other");
		return previous ? previous.apply(this, [event]) : undefined;
	};
	try {
		const result = await stages(env);
		const rejected = Promise.reject("app rejection");
		await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
		rejected.catch(() => {});
		return { ...result, seen };
	} finally {
		globalThis.onunhandledrejection = null;
	}
}

const terminations = { count: 0 };

/** workerd terminates the JavaScript of the request inside a callback started by the loop. */
async function terminate(env, ctx) {
	await new Promise(() =>
		setTimeout(() => {
			process.nextTick(() => {});
			setImmediate(() => {});
			terminations.count++;
			ctx.abort(new Error("terminated by the test"));
		}, 0)
	);
}

/** A request in flight when another one is terminated: a tick queued after I/O must still run with no rejections. */
async function inFlightDuringTermination(env) {
	const log = [];
	const rejections = [];
	const onRej = (event) => rejections.push(String(event.reason));
	addEventListener("unhandledrejection", onRej);
	try {
		const before = terminations.count;
		for (let waited = 0; terminations.count === before && waited < 5000; waited += 5) {
			await new Promise((resolve) => globalThis.setTimeout(resolve, 5));
		}
		log.push(terminations.count === before ? "no termination seen" : "termination seen");
		await env.BACKEND.fetch("http://backend/");
		const tick = new Promise((resolve) => process.nextTick(() => resolve("tick after I/O ran")));
		const late = new Promise((resolve) =>
			globalThis.setTimeout(() => resolve("tick after I/O did not run"), 500)
		);
		log.push(await Promise.race([tick, late]));
		await new Promise((resolve) => globalThis.setTimeout(resolve, 10));
		return { log, rejections };
	} finally {
		removeEventListener("unhandledrejection", onRej);
	}
}

const scenarios = {
	stages,
	nativeTimers,
	ticks,
	earlyImmediates,
	bodyWindow,
	crossRequestDrainWaiter,
	crossRequestDrainSetter,
	crossRequestImmediateWaiter,
	crossRequestImmediateSetter,
	handlerPropertyHardening,
	timerSemantics,
	isolation,
	listenerBeforeInit,
	chainedHandlers,
	terminate,
	inFlightDuringTermination,
};

export default {
	async fetch(request, env, ctx) {
		return runWithCloudflareRequestContext(request, env, ctx, async () => {
			const name = new URL(request.url).pathname.slice(1);
			const result = await scenarios[name](env, ctx);
			return Response.json({ ...result, stats: loop?.stats });
		});
	},
};
