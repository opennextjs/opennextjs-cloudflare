import { resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
	getCloudflareContext as GetCloudflareContext,
	initOpenNextCloudflareForDev as InitOpenNextCloudflareForDev,
} from "./cloudflare-context.js";

const getPlatformProxy = vi.hoisted(() => vi.fn());

vi.mock("wrangler", () => ({ getPlatformProxy }));

const contextSymbol = Symbol.for("__cloudflare-context__");

describe("initOpenNextCloudflareForDev", () => {
	let initOpenNextCloudflareForDev: typeof InitOpenNextCloudflareForDev;

	beforeEach(async () => {
		vi.resetModules();
		vi.stubGlobal("AsyncLocalStorage", undefined);
		({ initOpenNextCloudflareForDev } = await import("./cloudflare-context.js"));
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("returns the first call's promise and warns on subsequent calls", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const first = initOpenNextCloudflareForDev();
		expect(warn).not.toHaveBeenCalled();

		expect(initOpenNextCloudflareForDev()).toBe(first);
		expect(warn).toHaveBeenCalledOnce();
		await expect(first).resolves.toBeUndefined();
	});
});

describe("wrangler config forwarding", () => {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const g = globalThis as any;
	let originalRunInContext: unknown;
	let initOpenNextCloudflareForDev: typeof InitOpenNextCloudflareForDev;
	let getCloudflareContext: typeof GetCloudflareContext;

	beforeEach(async () => {
		// `initOpenNextCloudflareForDev` only runs once per module instance
		vi.resetModules();
		({ initOpenNextCloudflareForDev, getCloudflareContext } = await import("./cloudflare-context.js"));
		getPlatformProxy.mockReset().mockResolvedValue({ env: {}, cf: {}, ctx: {} });
		vi.stubEnv("NEXT_DEV_WRANGLER_CONFIG_PATH", "");
		vi.stubEnv("NEXT_DEV_WRANGLER_ENV", "");
		vi.stubEnv("NEXT_RUNTIME", "nodejs");
		delete g[contextSymbol];
		originalRunInContext = (await import("node:vm")).runInContext;
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		delete g[contextSymbol];
		(await import("node:vm")).default.runInContext = originalRunInContext as never;
	});

	it("initOpenNextCloudflareForDev persists an absolute configPath and the environment", async () => {
		vi.stubGlobal("AsyncLocalStorage", class {});
		await initOpenNextCloudflareForDev({ configPath: "custom.jsonc", environment: "staging" });

		expect(process.env.NEXT_DEV_WRANGLER_CONFIG_PATH).toBe(resolve("custom.jsonc"));
		expect(process.env.NEXT_DEV_WRANGLER_ENV).toBe("staging");
	});

	it("does not warn when the inherited NEXT_DEV_WRANGLER_ENV matches the environment option", async () => {
		// i.e. a `next build` SSG worker inheriting the value persisted by its parent process
		vi.stubEnv("NEXT_DEV_WRANGLER_ENV", "staging");
		vi.stubGlobal("AsyncLocalStorage", class {});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		await initOpenNextCloudflareForDev({ environment: "staging" });

		expect(warn).not.toHaveBeenCalled();
	});

	it("warns when NEXT_DEV_WRANGLER_ENV conflicts with the environment option", async () => {
		vi.stubEnv("NEXT_DEV_WRANGLER_ENV", "from-env");
		vi.stubGlobal("AsyncLocalStorage", class {});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		await initOpenNextCloudflareForDev({ environment: "staging" });

		expect(warn).toHaveBeenCalledOnce();
		expect(process.env.NEXT_DEV_WRANGLER_ENV).toBe("staging");
	});

	it("falls back to the env vars when the global context is absent", async () => {
		vi.stubEnv("NEXT_DEV_WRANGLER_CONFIG_PATH", "/abs/custom.jsonc");
		vi.stubEnv("NEXT_DEV_WRANGLER_ENV", "staging");

		await getCloudflareContext({ async: true });

		expect(getPlatformProxy).toHaveBeenCalledWith(
			expect.objectContaining({ configPath: "/abs/custom.jsonc", environment: "staging" })
		);
	});

	it("explicit options win over the env vars", async () => {
		vi.stubEnv("NEXT_DEV_WRANGLER_CONFIG_PATH", "/abs/from-env.jsonc");
		vi.stubEnv("NEXT_DEV_WRANGLER_ENV", "from-env");
		vi.stubGlobal("AsyncLocalStorage", class {});
		vi.spyOn(console, "warn").mockImplementation(() => {});

		await initOpenNextCloudflareForDev({ configPath: "explicit.jsonc", environment: "explicit" });

		expect(getPlatformProxy).toHaveBeenCalledWith(
			expect.objectContaining({ configPath: "explicit.jsonc", environment: "explicit" })
		);
		expect(process.env.NEXT_DEV_WRANGLER_CONFIG_PATH).toBe(resolve("explicit.jsonc"));
	});
});
