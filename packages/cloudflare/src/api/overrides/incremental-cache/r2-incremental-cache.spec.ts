import { error } from "@opennextjs/aws/adapters/logger.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { getCloudflareContext } from "../../cloudflare-context.js";
import r2IncrementalCache from "./r2-incremental-cache.js";

vi.mock("@opennextjs/aws/adapters/logger.js", () => ({
	error: vi.fn(),
}));

vi.mock("../../cloudflare-context.js", () => ({
	getCloudflareContext: vi.fn(),
}));

const DEFAULT_TIMEOUT_MS = 10_000;

/** A promise that never settles, like an R2 call that is accepted but never answered. */
const neverSettles = () => new Promise<never>(() => {});

const bucket = {
	get: vi.fn(),
	put: vi.fn(),
	delete: vi.fn(),
};

function setEnv(env: Record<string, unknown> = {}) {
	vi.mocked(getCloudflareContext).mockReturnValue({
		env: { NEXT_INC_CACHE_R2_BUCKET: bucket, ...env },
	} as unknown as ReturnType<typeof getCloudflareContext>);
}

describe("R2IncrementalCache", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		setEnv();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.resetAllMocks();
	});

	describe("get", () => {
		test("returns the entry and its upload time", async () => {
			bucket.get.mockResolvedValue({
				json: async () => ({ value: "cached" }),
				uploaded: new Date(1000),
			});

			await expect(r2IncrementalCache.get("key")).resolves.toEqual({
				value: { value: "cached" },
				lastModified: 1000,
			});
			expect(vi.getTimerCount()).toBe(0);
		});

		test("returns a cache miss when R2 never answers", async () => {
			bucket.get.mockImplementation(neverSettles);

			const result = r2IncrementalCache.get("key");
			await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);

			await expect(result).resolves.toBeNull();
			expect(error).toHaveBeenCalledWith("Failed to get from cache", expect.any(Error));
		});

		test("returns a cache miss when the body is never read", async () => {
			bucket.get.mockResolvedValue({ json: neverSettles, uploaded: new Date(1000) });

			const result = r2IncrementalCache.get("key");
			await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);

			await expect(result).resolves.toBeNull();
		});

		test.each([
			[500, "500"],
			[2000, "2e3"],
			[DEFAULT_TIMEOUT_MS, "abc"],
			[DEFAULT_TIMEOUT_MS, "0"],
			[DEFAULT_TIMEOUT_MS, "-5"],
			[DEFAULT_TIMEOUT_MS, "1.5"],
		])("waits %i ms when NEXT_INC_CACHE_R2_TIMEOUT_MS is %s", async (expectedMs, timeout) => {
			setEnv({ NEXT_INC_CACHE_R2_TIMEOUT_MS: timeout });
			bucket.get.mockImplementation(neverSettles);
			const settled = vi.fn();

			r2IncrementalCache.get("key").then(settled);
			await vi.advanceTimersByTimeAsync(expectedMs - 1);
			expect(settled).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(settled).toHaveBeenCalledWith(null);
		});
	});

	test("set gives up when R2 never answers", async () => {
		bucket.put.mockImplementation(neverSettles);

		const result = r2IncrementalCache.set("key", { type: "redirect", props: {} });
		await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);

		await expect(result).resolves.toBeUndefined();
		expect(error).toHaveBeenCalledWith("Failed to set to cache", expect.any(Error));
	});

	test("delete gives up when R2 never answers", async () => {
		bucket.delete.mockImplementation(neverSettles);

		const result = r2IncrementalCache.delete("key");
		await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);

		await expect(result).resolves.toBeUndefined();
		expect(error).toHaveBeenCalledWith("Failed to delete from cache", expect.any(Error));
	});
});
