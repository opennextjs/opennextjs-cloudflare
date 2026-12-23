import { error } from "@opennextjs/aws/adapters/logger.js";
import type { QueueMessage } from "@opennextjs/aws/types/overrides.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getCloudflareContext } from "../../cloudflare-context.js";
import doQueue from "./do-queue.js";

vi.mock("@opennextjs/aws/adapters/logger.js", () => ({
	error: vi.fn(),
}));

vi.mock("../../cloudflare-context.js", () => ({
	getCloudflareContext: vi.fn(),
}));

const SEND_TIMEOUT_MS = 15_000;

const revalidate = vi.fn();
const namespace = {
	idFromName: vi.fn((name: string) => `id-${name}`),
	get: vi.fn(() => ({ revalidate })),
};

const msg: QueueMessage = {
	MessageBody: { host: "test.local", url: "/test", eTag: "etag", lastModified: 0 },
	MessageGroupId: "group",
	MessageDeduplicationId: "dedup",
};

function setEnv(env: Record<string, unknown>) {
	vi.mocked(getCloudflareContext).mockReturnValue({ env } as unknown as ReturnType<
		typeof getCloudflareContext
	>);
}

describe("doQueue", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		setEnv({ NEXT_CACHE_DO_QUEUE: namespace });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it("sends the message to the durable object of its group", async () => {
		revalidate.mockResolvedValue(undefined);

		await doQueue.send(msg);

		expect(namespace.get).toHaveBeenCalledWith("id-group");
		expect(revalidate).toHaveBeenCalledWith(msg);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("throws when the durable object binding is missing", async () => {
		setEnv({});

		await expect(doQueue.send(msg)).rejects.toThrow("No durable object binding for cache revalidation");
	});

	it("rejects with the error of the durable object", async () => {
		revalidate.mockRejectedValue(new Error("durable object error"));

		await expect(doQueue.send(msg)).rejects.toThrow("durable object error");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("stops waiting when the durable object never answers", async () => {
		revalidate.mockReturnValue(new Promise(() => {}));
		const onResolved = vi.fn();

		doQueue.send(msg).then(onResolved);

		await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1);
		expect(onResolved).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(onResolved).toHaveBeenCalled();
		expect(error).toHaveBeenCalledWith("The durable object queue did not answer within 15000ms for /test");
	});

	it("still waits for a durable object at its maximum number of revalidations", async () => {
		// A slot is freed after at most the default revalidation timeout (10s)
		revalidate.mockReturnValue(new Promise((resolve) => setTimeout(resolve, 10_000)));

		const result = doQueue.send(msg);
		await vi.advanceTimersByTimeAsync(10_000);

		await expect(result).resolves.toBeUndefined();
		expect(error).not.toHaveBeenCalled();
	});
});
