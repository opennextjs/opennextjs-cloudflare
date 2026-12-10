import { error } from "@opennextjs/aws/adapters/logger.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OpenNextCloudflareEnv } from "../cloudflare-context.js";
import { internalPurgeCacheByTags, isRevalidatedResponse, requestPurgeCacheByTags } from "./internal.js";

vi.mock("@opennextjs/aws/adapters/logger.js", () => ({
	error: vi.fn(),
}));

describe("cache purge requests", () => {
	const env = { CACHE_PURGE_ZONE_ID: "zone", CACHE_PURGE_API_TOKEN: "token" } as OpenNextCloudflareEnv;

	beforeEach(() => {
		vi.mocked(error).mockClear();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	describe("requestPurgeCacheByTags", () => {
		it("returns success without logging", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ success: true, errors: [] })));

			await expect(requestPurgeCacheByTags(env, ["tag"])).resolves.toEqual({ status: "purge-success" });
			expect(error).not.toHaveBeenCalled();
		});

		it("reports missing credentials without logging", async () => {
			await expect(requestPurgeCacheByTags({} as OpenNextCloudflareEnv, ["tag"])).resolves.toEqual({
				status: "missing-credentials",
				message: expect.any(String),
			});
			expect(error).not.toHaveBeenCalled();
		});

		it("reports rate limiting without logging", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 429 })));

			await expect(requestPurgeCacheByTags(env, ["tag"])).resolves.toEqual({
				status: "rate-limit-exceeded",
				message: expect.any(String),
			});
			expect(error).not.toHaveBeenCalled();
		});

		it("describes API errors without logging", async () => {
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(Response.json({ success: false, errors: [{ code: 1, message: "boom" }] }))
			);

			await expect(requestPurgeCacheByTags(env, ["tag"])).resolves.toEqual({
				status: "purge-failed",
				message: expect.stringContaining("1: boom"),
			});
			expect(error).not.toHaveBeenCalled();
		});

		it("describes fetch errors without logging", async () => {
			vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));

			await expect(requestPurgeCacheByTags(env, ["tag"])).resolves.toEqual({
				status: "purge-failed",
				message: expect.stringContaining("network down"),
			});
			expect(error).not.toHaveBeenCalled();
		});
	});

	describe("internalPurgeCacheByTags", () => {
		it("returns the status and logs failures once", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 429 })));

			await expect(internalPurgeCacheByTags(env, ["tag"])).resolves.toBe("rate-limit-exceeded");
			expect(error).toHaveBeenCalledOnce();
		});

		it("does not log successful purges", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ success: true, errors: [] })));

			await expect(internalPurgeCacheByTags(env, ["tag"])).resolves.toBe("purge-success");
			expect(error).not.toHaveBeenCalled();
		});
	});
});

describe("isRevalidatedResponse", () => {
	it.each<[string, Record<string, string>, boolean]>([
		["x-nextjs-cache: REVALIDATED", { "x-nextjs-cache": "REVALIDATED" }, true],
		["x-nextjs-cache: HIT", { "x-nextjs-cache": "HIT" }, false],
		["no cache headers", {}, false],
		[
			"postponed with x-opennext-revalidated",
			{ "x-nextjs-postponed": "1", "x-opennext-revalidated": "1" },
			true,
		],
		["postponed without x-opennext-revalidated", { "x-nextjs-postponed": "1" }, false],
		["x-opennext-revalidated without postponed", { "x-opennext-revalidated": "1" }, false],
		[
			"postponed with x-nextjs-cache: HIT",
			{ "x-nextjs-cache": "HIT", "x-nextjs-postponed": "1", "x-opennext-revalidated": "1" },
			false,
		],
	])("%s -> %s", (_, headers, expected) => {
		expect(isRevalidatedResponse(new Response(null, { headers }))).toBe(expected);
	});
});
