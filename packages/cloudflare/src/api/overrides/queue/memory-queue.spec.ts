import { error } from "@opennextjs/aws/adapters/logger.js";
import { generateMessageGroupId } from "@opennextjs/aws/core/routing/queue.js";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import cache, { DEFAULT_REVALIDATION_TIMEOUT_MS } from "./memory-queue.js";

const mockServiceWorkerFetch = vi.fn();
vi.mock("@opennextjs/aws/adapters/logger.js", () => ({
	error: vi.fn(),
}));

vi.mock("../../cloudflare-context", () => ({
	getCloudflareContext: () => ({
		env: { WORKER_SELF_REFERENCE: { fetch: mockServiceWorkerFetch } },
	}),
}));

const generateMessageBody = ({ host, url }: { host: string; url: string }) => ({
	host,
	url,
	eTag: "etag",
	lastModified: Date.now(),
});

describe("MemoryQueue", () => {
	beforeAll(() => {
		globalThis.internalFetch = vi.fn().mockReturnValue(new Promise((res) => setTimeout(() => res(true), 1)));
	});

	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubEnv("NEXT_PREVIEW_MODE_ID", "id");
		return () => {
			vi.useRealTimers();
			vi.unstubAllEnvs();
		};
	});

	it("should process revalidations for a path", async () => {
		const firstRequest = cache.send({
			MessageBody: generateMessageBody({ host: "test.local", url: "/test" }),
			MessageGroupId: generateMessageGroupId("/test"),
			MessageDeduplicationId: "/test",
		});
		vi.advanceTimersByTime(DEFAULT_REVALIDATION_TIMEOUT_MS);
		await firstRequest;
		expect(mockServiceWorkerFetch).toHaveBeenCalledTimes(1);

		const secondRequest = cache.send({
			MessageBody: generateMessageBody({ host: "test.local", url: "/test" }),
			MessageGroupId: generateMessageGroupId("/test"),
			MessageDeduplicationId: "/test",
		});
		vi.advanceTimersByTime(1);
		await secondRequest;
		expect(mockServiceWorkerFetch).toHaveBeenCalledTimes(2);
	});

	it("should process revalidations for multiple paths", async () => {
		const firstRequest = cache.send({
			MessageBody: generateMessageBody({ host: "test.local", url: "/test" }),
			MessageGroupId: generateMessageGroupId("/test"),
			MessageDeduplicationId: "/test",
		});
		vi.advanceTimersByTime(1);
		await firstRequest;
		expect(mockServiceWorkerFetch).toHaveBeenCalledTimes(1);

		const secondRequest = cache.send({
			MessageBody: generateMessageBody({ host: "test.local", url: "/test" }),
			MessageGroupId: generateMessageGroupId("/other"),
			MessageDeduplicationId: "/other",
		});
		vi.advanceTimersByTime(1);
		await secondRequest;
		expect(mockServiceWorkerFetch).toHaveBeenCalledTimes(2);
	});

	it("should de-dupe revalidations", async () => {
		const requests = [
			cache.send({
				MessageBody: generateMessageBody({ host: "test.local", url: "/test" }),
				MessageGroupId: generateMessageGroupId("/test"),
				MessageDeduplicationId: "/test",
			}),
			cache.send({
				MessageBody: generateMessageBody({ host: "test.local", url: "/test" }),
				MessageGroupId: generateMessageGroupId("/test"),
				MessageDeduplicationId: "/test",
			}),
		];
		vi.advanceTimersByTime(1);
		await Promise.all(requests);
		expect(mockServiceWorkerFetch).toHaveBeenCalledTimes(1);
	});

	it.each<[string, Record<string, string>, boolean]>([
		["x-nextjs-cache: REVALIDATED", { "x-nextjs-cache": "REVALIDATED" }, false],
		[
			"a postponed response with x-opennext-revalidated",
			{ "x-nextjs-postponed": "1", "x-opennext-revalidated": "1" },
			false,
		],
		["a postponed response without x-opennext-revalidated", { "x-nextjs-postponed": "1" }, true],
	])("should log an error only on failure: %s", async (_, headers, logsError) => {
		vi.mocked(error).mockClear();
		mockServiceWorkerFetch.mockResolvedValueOnce(new Response(null, { headers }));
		await cache.send({
			MessageBody: generateMessageBody({ host: "test.local", url: "/ppr" }),
			MessageGroupId: generateMessageGroupId("/ppr"),
			MessageDeduplicationId: "/ppr",
		});
		expect(error).toHaveBeenCalledTimes(logsError ? 1 : 0);
	});
});
