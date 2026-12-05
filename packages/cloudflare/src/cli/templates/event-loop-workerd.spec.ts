import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { createTestHarness } from "wrangler";

import { getInstalledNextPackages } from "../build/utils/test-patch.js";

// Runs on workerd, through Wrangler, with the `init.js` of the Worker.
let directory: string;

beforeAll(async () => {
	directory = await mkdtemp(path.join(tmpdir(), "open-next-event-loop-"));
	const fixture = (name: string) => fileURLToPath(new URL(`./test-fixtures/${name}`, import.meta.url));
	const [next16] = getInstalledNextPackages(["e2e/experimental"]);
	const realFastSetImmediate = path.join(
		next16!.dir,
		"dist/server/node-environment-extensions/fast-set-immediate.external.js"
	);

	await Promise.all([
		writeFile(path.join(directory, "next-env.mjs"), "export {};\n"),
		build({
			entryPoints: [fixture("event-loop-worker.mjs")],
			outfile: path.join(directory, "worker.mjs"),
			bundle: true,
			platform: "node",
			format: "esm",
			external: ["./next-env.mjs"],
			define: {
				__CACHE_COMPONENTS_EVENT_LOOP__: "true",
				__BUILD_TIMESTAMP_MS__: "0",
				__NEXT_BASE_PATH__: '""',
				__ASSETS_RUN_WORKER_FIRST__: "false",
				__DEPLOYMENT_ID__: '""',
				__TRAILING_SLASH__: "false",
			},
		}),
		build({
			entryPoints: [fixture("event-loop-swallow-checkpoint.mjs")],
			outfile: path.join(directory, "swallow-checkpoint.mjs"),
			bundle: true,
			platform: "node",
			format: "esm",
			external: ["./next-env.mjs"],
			banner: {
				js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire("file:///worker.js");',
			},
			alias: {
				"next-fast-set-immediate": realFastSetImmediate,
			},
			define: {
				__CACHE_COMPONENTS_EVENT_LOOP__: "true",
				__BUILD_TIMESTAMP_MS__: "0",
				__NEXT_BASE_PATH__: '""',
				__ASSETS_RUN_WORKER_FIRST__: "false",
				__DEPLOYMENT_ID__: '""',
				__TRAILING_SLASH__: "false",
			},
		}),
		build({
			entryPoints: [fixture("event-loop-backend.mjs")],
			outfile: path.join(directory, "backend.mjs"),
			bundle: true,
			format: "esm",
		}),
	]);
}, 30_000);

afterAll(async () => {
	if (directory) await rm(directory, { recursive: true, force: true });
});

type Result = { log: string[]; warnings?: string[]; seen?: string[] };

async function startWorker(compatibilityFlags: string[] = [], main = "worker.mjs") {
	const harness = createTestHarness({
		root: directory,
		workers: [
			{
				config: {
					name: "event-loop-test",
					main,
					compatibility_date: "2026-08-01",
					compatibility_flags: ["nodejs_compat", ...compatibilityFlags],
					services: [{ binding: "BACKEND", service: "event-loop-backend" }],
				},
			},
			{
				config: {
					name: "event-loop-backend",
					main: "backend.mjs",
					compatibility_date: "2026-08-01",
				},
			},
		],
	});
	onTestFinished(() => harness.close());
	await harness.listen();
	const worker = harness.getWorker("event-loop-test");
	return {
		fetch: (scenario: string) => worker.fetch(`http://worker/${scenario}`),
		run: async (scenario: string): Promise<Result> => {
			const response = await worker.fetch(`http://worker/${scenario}`);
			const body = await response.text();
			expect(response.status, body).toBe(200);
			return JSON.parse(body);
		},
	};
}

const stagesInOrder = [
	"task 1",
	"own work 1",
	"own work 2",
	"own work 3",
	"own work 4",
	"own work done",
	"task 2",
	"task 3",
	"stages done",
	"immediate of task 1",
	"external result",
];

describe("event loop on workerd", { timeout: 30_000 }, () => {
	it("finishes the work of a stage before the next one and keeps I/O results out of the stages", async () => {
		const { run } = await startWorker();

		for (let i = 0; i < 5; i++) {
			expect(await run("stages")).toMatchObject({ log: stagesInOrder, warnings: [] });
		}
	});

	it("can tell: native timers let the result of the binding in between", async () => {
		const { run } = await startWorker();

		const { log } = await run("nativeTimers");
		expect(log.indexOf("external result")).toBeGreaterThan(-1);
		expect(log.indexOf("external result")).toBeLessThan(log.indexOf("timer 20"));
	});

	it("keeps the stages of overlapping requests apart", async () => {
		const { run } = await startWorker();

		const results = await Promise.all(Array.from({ length: 12 }, () => run("stages")));
		for (const result of results) {
			expect(result).toMatchObject({ log: stagesInOrder, warnings: [] });
		}
	});

	it("runs ticks in the order of Node.js", async () => {
		const { run } = await startWorker();

		expect((await run("ticks")).log).toEqual([
			"tick A",
			"tick D",
			"promise B",
			"microtask C",
			"promise F",
			"microtask G",
			"tick E (queued by a promise reaction)",
		]);
	});

	it("runs a tick queued from a microtask once the microtask queue is empty", async () => {
		const { run } = await startWorker();

		expect((await run("earlyImmediates")).log).toEqual(["1000 promise hops", "after microtasks"]);
	});

	it("reads a body held in memory before the next immediate, and the binding result after it", async () => {
		const { run } = await startWorker();

		for (let i = 0; i < 5; i++) {
			expect((await run("bodyWindow")).log).toEqual(["body read", "deadline", "external result"]);
		}
	});

	it("reads the bodies that Next.js holds in memory within a stage", async () => {
		const { run } = await startWorker();

		for (let i = 0; i < 5; i++) {
			expect(await run("heldBodies")).toMatchObject({
				log: [
					"task 1",
					"json cached",
					"text 18",
					"string body read",
					"task 2",
					"stages done",
					"external result",
				],
				warnings: [],
			});
		}
	});

	it("reads a body held in memory as the runtime does, including disturbed streams", async () => {
		const { run } = await startWorker();

		type Semantics = {
			fixed: unknown[];
			native: unknown[];
			inMicrotasks: unknown[];
			edgeCases: {
				consumedStreamThrew: boolean;
				cancelledStreamThrew: boolean;
				touchedThenReleased: string;
				mutatedSource: string;
				nestedTee: string[];
				detachedBuffer: string[];
				bufferSubclass: string;
				viewSubclass: { text: string; stream: string };
				nullProtoDataView: string;
				outOfBoundsDataView: { response: string; native: string };
				outOfBoundsTypedArray: { response: string; native: string };
				resizedInBoundsDataView: string;
			};
		};
		const { fixed, native, inMicrotasks, edgeCases } = (await run(
			"heldBodySemantics"
		)) as unknown as Semantics;
		expect(fixed).toEqual(native);
		// The blob of a string body has the type `text/plain;charset=UTF-8`, which the runtime builds.
		expect(inMicrotasks.filter((settled) => settled !== true)).toEqual([
			"string: blob",
			"string with a byte order mark: blob",
			"not JSON: blob",
		]);
		expect(edgeCases).toEqual({
			consumedStreamThrew: true,
			cancelledStreamThrew: true,
			touchedThenReleased: "untouched",
			mutatedSource: "ABC",
			nestedTee: ["nested-tee", "nested-tee", "nested-tee"],
			detachedBuffer: ["", ""],
			bufferSubclass: "bc",
			viewSubclass: { text: "bc", stream: "bc" },
			nullProtoDataView: "bc",
			outOfBoundsDataView: { response: "", native: "" },
			outOfBoundsTypedArray: { response: "", native: "" },
			resizedInBoundsDataView: "bc",
		});
	});

	it("keeps a live frame intact when another request continues during a built-in load", async () => {
		const { run } = await startWorker();

		const waiter = run("crossRequestDrainWaiter");
		const setter = await run("crossRequestDrainSetter");
		expect(setter).toMatchObject({
			log: [
				"task 1",
				"setter tick 1",
				"task 2",
				"task 3",
				"stages done",
				"setter immediate",
				"external result",
			],
			warnings: [],
		});
		expect((await waiter).log).toEqual(["waiter tick ran"]);
	});

	it("does not bind a request's immediates to another request's I/O context", async () => {
		const { run } = await startWorker();

		const waiter = run("crossRequestImmediateWaiter");
		await run("crossRequestImmediateSetter");
		expect(await waiter).toMatchObject({
			log: ["y timer", "y immediate after x ended"],
			rejections: [],
		});
	});

	it("preserves handler property semantics, unwraps save/restore, and resists deletion or then patches", async () => {
		const { run } = await startWorker();

		expect(await run("handlerPropertyHardening")).toMatchObject({
			initialNull: true,
			bareCallThrew: false,
			seenByDefault: ["app-err-1"],
			stagesOk: true,
			afterSaveRestore: ["app-err-2"],
			deleteThrew: true,
			defineThrew: true,
			sawCheckpointInThen: false,
		});
	});

	it("matches Node.js timer cancellation and refresh() semantics on workerd", async () => {
		const { run } = await startWorker();

		expect(await run("timerSemantics")).toMatchObject({
			close: ["F2"],
			dispose: ["F2"],
			numeric: ["F2"],
			refreshRuns: 2,
			promisifiedTimeout: "finished",
			promisifiedTimeoutErrors: {
				wrappedAbort: "ABORT_ERR",
				stringDelay: "ERR_INVALID_ARG_TYPE",
				arrayOptions: "ERR_INVALID_ARG_TYPE",
				invalidSignal: "ERR_INVALID_ARG_TYPE",
			},
		});
	});

	it("hides its rejections from the rejection handlers of the app", async () => {
		const { run } = await startWorker();

		const result = await run("isolation");
		expect(result.log).toEqual(stagesInOrder);
		expect(result.seen).toEqual([
			"onunhandledrejection: app rejection",
			"listener: app rejection",
			"rejectionhandled: undefined",
		]);
	});

	it("is not stopped by an unhandledrejection listener added before it", async () => {
		const { run } = await startWorker();

		for (let i = 0; i < 3; i++) {
			const result = await run("listenerBeforeInit");
			expect(result).toMatchObject({ log: stagesInOrder, warnings: [] });
			expect(result.seen).toEqual(["listener added before init: app rejection"]);
		}
	});

	it("keeps the handlers of the app that call the handler they replaced", async () => {
		const { run } = await startWorker();

		const result = await run("chainedHandlers");
		expect(result).toMatchObject({ log: stagesInOrder, warnings: [] });
		expect(result.seen).toEqual(["second handler: app rejection", "first handler: app rejection"]);
	});

	it("carries on when workerd terminates a callback of the loop", async () => {
		const { fetch, run } = await startWorker();

		const inFlight = run("inFlightDuringTermination");
		const terminated = await fetch("terminate").then(
			(response) => response.status,
			() => "error"
		);
		expect(terminated).not.toBe(200);
		expect(await inFlight).toMatchObject({
			log: ["termination seen", "tick after I/O ran"],
			rejections: [],
		});
		for (let i = 0; i < 3; i++) {
			expect(await run("stages")).toMatchObject({ log: stagesInOrder, warnings: [] });
		}
	});

	it("refuses to render without the checkpoint compatibility flag", async () => {
		const { fetch } = await startWorker(["no_unhandled_rejection_after_microtask_checkpoint"]);

		// The harness hands the error of the Worker over as an exception, or as a 500.
		const outcome = await fetch("stages").then(
			async (response) => `${response.status} ${await response.text()}`,
			(error: unknown) => String(error)
		);
		expect(outcome).not.toMatch(/^200/);
		expect(outcome).toContain("unhandled_rejection_after_microtask_checkpoint");
	});

	it("fails explicitly without running later stages and isolates healthy requests when a checkpoint is dropped", async () => {
		const { fetch, run } = await startWorker([], "swallow-checkpoint.mjs");

		// 1. Isolated failure followed immediately by a healthy request.
		const isolatedOutcome = await fetch("swallow").then(
			async (response) => `${response.status} ${await response.text()}`,
			(error: unknown) => String(error)
		);
		expect(isolatedOutcome).not.toMatch(/^200/);
		expect(isolatedOutcome).toContain("Pending render stages were cancelled");

		const status = await fetch("status");
		expect(await status.json()).toEqual({
			stage1Ran: true,
			stage2Ran: false,
			pendingImmediatesError: null,
		});

		const afterIsolated = await run("healthy");
		expect(afterIsolated).toMatchObject({
			log: ["stage 1", "microtask tick", "fast immediate", "stage 2"],
		});

		// 2. Overlapping healthy request while another request drops a checkpoint (6 rounds).
		for (let round = 0; round < 6; round++) {
			const [dropped, healthy] = await Promise.all([
				fetch("swallow").then(
					async (response) => `${response.status} ${await response.text()}`,
					(error: unknown) => String(error)
				),
				run("healthy"),
			]);
			expect(dropped).not.toMatch(/^200/);
			expect(dropped).toContain("Pending render stages were cancelled");
			expect(healthy).toMatchObject({
				log: ["stage 1", "microtask tick", "fast immediate", "stage 2"],
			});
			const roundStatus = await fetch("status");
			expect(await roundStatus.json()).toEqual({
				stage1Ran: true,
				stage2Ran: false,
				pendingImmediatesError: null,
			});
		}
	});
});
