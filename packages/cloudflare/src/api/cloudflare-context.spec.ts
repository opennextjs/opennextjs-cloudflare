import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { initOpenNextCloudflareForDev as InitOpenNextCloudflareForDev } from "./cloudflare-context.js";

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

	it("resolves on the first call", async () => {
		await expect(initOpenNextCloudflareForDev()).resolves.toBeUndefined();
	});

	it("throws when called a second time in the same process", async () => {
		await initOpenNextCloudflareForDev();
		expect(() => initOpenNextCloudflareForDev()).toThrow(
			/`initOpenNextCloudflareForDev` was called more than once in the same process/
		);
	});
});
