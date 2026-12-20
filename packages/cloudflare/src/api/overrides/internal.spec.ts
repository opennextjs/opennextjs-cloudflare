import { error } from "@opennextjs/aws/adapters/logger.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internalPurgeCacheByTags, isRevalidatedResponse, requestPurgeCacheByTags } from "./internal.js";

vi.mock("@opennextjs/aws/adapters/logger.js", () => ({
	error: vi.fn(),
}));

describe("cache purge requests", () => {
	const env = { CACHE_PURGE_ZONE_ID: "zone", CACHE_PURGE_API_TOKEN: "token" } as CloudflareEnv;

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

		it("sends at most 100 tags per request", async () => {
			// The Cloudflare API rejects a purge request with more than 100 tags.
			const fetchMock = vi.fn().mockImplementation(async (_url: string, init: { body: string }) => {
				const { tags } = JSON.parse(init.body) as { tags: string[] };
				return tags.length > 100
					? Response.json({ success: false, errors: [{ code: 1000, message: "too many tags" }] })
					: Response.json({ success: true, errors: [] });
			});
			vi.stubGlobal("fetch", fetchMock);
			const tags = Array.from({ length: 250 }, (_, i) => `tag-${i}`);

			await expect(requestPurgeCacheByTags(env, tags)).resolves.toEqual({ status: "purge-success" });

			const sent = fetchMock.mock.calls.map(([, init]) => (JSON.parse(init.body) as { tags: string[] }).tags);
			expect(sent.map((batch) => batch.length)).toEqual([100, 100, 50]);
			expect(sent.flat()).toEqual(tags);
		});

		it("sends no request for an empty tag list", async () => {
			const fetchMock = vi.fn();
			vi.stubGlobal("fetch", fetchMock);

			await expect(requestPurgeCacheByTags(env, [])).resolves.toEqual({ status: "purge-success" });
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it("stops at the first failing batch", async () => {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(Response.json({ success: true, errors: [] }))
				.mockResolvedValueOnce(new Response(null, { status: 429 }));
			vi.stubGlobal("fetch", fetchMock);
			const tags = Array.from({ length: 250 }, (_, i) => `tag-${i}`);

			await expect(requestPurgeCacheByTags(env, tags)).resolves.toEqual({
				status: "rate-limit-exceeded",
				message: expect.any(String),
			});
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});

		it("reports missing credentials without logging", async () => {
			await expect(requestPurgeCacheByTags({} as CloudflareEnv, ["tag"])).resolves.toEqual({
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
