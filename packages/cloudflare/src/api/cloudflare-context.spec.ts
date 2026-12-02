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

	it("returns the first call's promise and warns on subsequent calls", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const first = initOpenNextCloudflareForDev();
		expect(warn).not.toHaveBeenCalled();

		expect(initOpenNextCloudflareForDev()).toBe(first);
		expect(warn).toHaveBeenCalledOnce();
		await expect(first).resolves.toBeUndefined();
	});
});
