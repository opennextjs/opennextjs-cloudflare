// Simulates code loaded before `init.js` that locks `onunhandledrejection` and swallows selected checkpoints.
Object.defineProperty(globalThis, "onunhandledrejection", {
	configurable: false,
	enumerable: true,
	get: () => null,
	set: () => {},
});

let swallowNextCheckpoint = false;
addEventListener("unhandledrejection", (event) => {
	if (!swallowNextCheckpoint) return;
	if (!String(event.reason).includes("OpenNext microtask checkpoint")) return;
	swallowNextCheckpoint = false;
	event.preventDefault();
	event.stopImmediatePropagation();
});

// Load `init.ts` first so the event loop installs before Next.js's real `fast-set-immediate.external.js`
// captures `process.nextTick` and `globalThis.setImmediate`, matching production startup order.
const { runWithCloudflareRequestContext } = await import("../init.ts");
const loop = globalThis[Symbol.for("__opennext-event-loop__")];
const { DANGEROUSLY_runPendingImmediatesAfterCurrentTask, expectNoPendingImmediates } = await import(
	"next-fast-set-immediate"
);

let stage1Ran = false;
let stage2Ran = false;

async function runStagedRender(swallow) {
	const log = [];
	await new Promise((resolve) => {
		const first = loop.setTimeout(() => {
			if (swallow) {
				stage1Ran = true;
				swallowNextCheckpoint = true;
			}
			log.push("stage 1");
			DANGEROUSLY_runPendingImmediatesAfterCurrentTask();
			// Queue both a fast immediate and a microtask-deferred nextTick, as Next.js 16.5 does.
			globalThis.setImmediate(() => log.push("fast immediate"));
			queueMicrotask(() => process.nextTick(() => log.push("microtask tick")));
		}, 0);
		const second = loop.setTimeout(() => {
			if (swallow) stage2Ran = true;
			log.push("stage 2");
			resolve();
		}, 0);
		second._idleStart = first._idleStart;
	});
	expectNoPendingImmediates();
	return { log };
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (url.pathname === "/status") {
			let pendingImmediatesError = null;
			try {
				expectNoPendingImmediates();
			} catch (err) {
				pendingImmediatesError = String(err);
			}
			return Response.json({ stage1Ran, stage2Ran, pendingImmediatesError });
		}
		const swallow = url.pathname === "/swallow";
		if (swallow) {
			stage1Ran = false;
			stage2Ran = false;
		}
		return runWithCloudflareRequestContext(request, env, ctx, async () => {
			const result = await runStagedRender(swallow);
			return Response.json(result);
		});
	},
};
