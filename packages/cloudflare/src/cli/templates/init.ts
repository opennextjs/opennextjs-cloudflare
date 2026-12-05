/**
 * Initialization for the workerd runtime.
 *
 * The file must be imported at the top level the worker.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import process from "node:process";
import stream from "node:stream";

import { error } from "@opennextjs/aws/adapters/logger.js";

import { type EventLoop, hasMicrotaskCheckpoint, installEventLoop } from "./event-loop.js";
import { installInMemoryBodies } from "./in-memory-bodies.js";
// @ts-expect-error: resolved by wrangler build
import * as nextEnvVars from "./next-env.mjs";

const cloudflareContextALS = new AsyncLocalStorage();
const requestAborts = new WeakMap<object, (error: Error) => void>();

const stageAbortedMessage =
	"Cache Components: workerd did not report the end of the microtask queue. Pending render stages were cancelled to prevent request-time data from reaching cached output. Code that redefines `globalThis.onunhandledrejection` and stops the `unhandledrejection` event can cause this.";

// Note: this symbol needs to be kept in sync with `src/api/get-cloudflare-context.ts`
Object.defineProperty(globalThis, Symbol.for("__cloudflare-context__"), {
	get() {
		return cloudflareContextALS.getStore();
	},
});

const eventLoopState = __CACHE_COMPONENTS_EVENT_LOOP__ ? setUpEventLoop() : undefined;

function setUpEventLoop(): { loop: EventLoop } | { error: Error } {
	if (!hasMicrotaskCheckpoint()) {
		return {
			error: new Error(
				"Cache Components needs the `unhandled_rejection_after_microtask_checkpoint` compatibility flag, which is on by default from the compatibility date 2026-03-03. Set `compatibility_date` to 2026-03-03 or later (and remove `no_unhandled_rejection_after_microtask_checkpoint` if set), or add `unhandled_rejection_after_microtask_checkpoint` to `compatibility_flags`, in your wrangler config."
			),
		};
	}
	if (typeof WeakRef !== "function") {
		return {
			error: new Error(
				"Cache Components needs `WeakRef`, which is on by default from the compatibility date 2025-05-05. Set `compatibility_date` to 2026-03-03 or later in your wrangler config, and remove `disable_weak_ref` from `compatibility_flags` if set."
			),
		};
	}
	let reported = false;
	const loop = installEventLoop({
		currentRequest: () => cloudflareContextALS.getStore() as object | undefined,
		onBlocked: (request, stageCancelled) => {
			if (!reported) {
				reported = true;
				error(stageAbortedMessage);
			}
			if (stageCancelled && request !== undefined) {
				requestAborts.get(request)?.(new Error(stageAbortedMessage));
			}
		},
	});
	// Must run after `installEventLoop`, which captures native `Response` for turns.
	installInMemoryBodies();
	return { loop };
}

/**
 * Executes the handler with the Cloudflare context.
 */
export async function runWithCloudflareRequestContext(
	request: Request,
	env: CloudflareEnv,
	ctx: ExecutionContext,
	handler: () => Promise<Response>
): Promise<Response> {
	if (eventLoopState && "error" in eventLoopState) {
		throw eventLoopState.error;
	}
	init(request, env);

	const store = { env, ctx, cf: request.cf };
	if (!eventLoopState) {
		return cloudflareContextALS.run(store, handler);
	}
	eventLoopState.loop.onTaskBoundary();

	let abortRequest: ((error: Error) => void) | undefined;
	const aborted = new Promise<never>((_, reject) => {
		abortRequest = reject;
	});
	requestAborts.set(store, abortRequest!);
	try {
		const result = cloudflareContextALS.run(store, handler);
		return await Promise.race([result, aborted]);
	} finally {
		requestAborts.delete(store);
	}
}

let initialized = false;

/**
 * Initializes the runtime on the first call,
 * no-op on subsequent invocations.
 */
function init(request: Request, env: CloudflareEnv) {
	if (initialized) {
		return;
	}
	initialized = true;

	const url = new URL(request.url);

	initRuntime();
	populateProcessEnv(url, env);
}

function initRuntime() {
	globalThis.__dirname ??= "";
	globalThis.__filename ??= "";
	// Some packages rely on `import.meta.url` but it is undefined in workerd
	// For example it causes a bunch of issues, and will make even import crash with payload
	import.meta.url ??= "file:///worker.js";

	// Do not crash on cache not supported
	// https://github.com/cloudflare/workerd/pull/2434
	// compatibility flag "cache_option_enabled" -> does not support "force-cache"
	const __original_fetch = globalThis.fetch;

	globalThis.fetch = (input, init) => {
		if (init) {
			delete (init as { cache: unknown }).cache;
		}
		return __original_fetch(input, init);
	};

	const CustomRequest = class extends globalThis.Request {
		constructor(input: RequestInfo | URL, init?: RequestInit) {
			if (init) {
				delete (init as { cache: unknown }).cache;
				// https://github.com/cloudflare/workerd/issues/2746
				// https://github.com/cloudflare/workerd/issues/3245
				Object.defineProperty(init, "body", {
					// @ts-ignore
					value: init.body instanceof stream.Readable ? ReadableStream.from(init.body) : init.body,
				});
			}
			super(input, init);
		}
	};

	Object.assign(globalThis, {
		Request: CustomRequest,
		__BUILD_TIMESTAMP_MS__,
		__NEXT_BASE_PATH__,
		__ASSETS_RUN_WORKER_FIRST__,
		__TRAILING_SLASH__,
		// The external middleware will use the convertTo function of the `edge` converter
		// by default it will try to fetch the request, but since we are running everything in the same worker
		// we need to use the request as is.
		__dangerous_ON_edge_converter_returns_request: true,
	});
}

/**
 * Populate process.env with:
 * - the environment variables and secrets from the cloudflare platform
 * - the variables from Next .env* files
 * - the origin resolver information
 */
function populateProcessEnv(url: URL, env: CloudflareEnv) {
	for (const [key, value] of Object.entries(env)) {
		if (typeof value === "string") {
			process.env[key] = value;
		}
	}

	const mode = env.NEXTJS_ENV ?? "production";
	if (nextEnvVars[mode]) {
		for (const key in nextEnvVars[mode]) {
			process.env[key] ??= nextEnvVars[mode][key];
		}
	}

	// Set the default Origin for the origin resolver.
	// This is only needed for an external middleware bundle
	process.env.OPEN_NEXT_ORIGIN = JSON.stringify({
		default: {
			host: url.hostname,
			protocol: url.protocol.slice(0, -1),
			port: url.port,
		},
	});

	// `__DEPLOYMENT_ID__` is a string (passed via ESBuild).
	if (__DEPLOYMENT_ID__) {
		process.env.DEPLOYMENT_ID = __DEPLOYMENT_ID__;
	}
}

declare global {
	// Build timestamp
	var __BUILD_TIMESTAMP_MS__: number;
	// Whether the server bundle has the Cache Components scheduler
	var __CACHE_COMPONENTS_EVENT_LOOP__: boolean;
	// Next basePath
	var __NEXT_BASE_PATH__: string;
	// Value of `run_worker_first` for the asset binding
	var __ASSETS_RUN_WORKER_FIRST__: boolean | string[] | undefined;
	// Deployment ID
	var __DEPLOYMENT_ID__: string;
	// Next trailingSlash config
	var __TRAILING_SLASH__: boolean;
}
