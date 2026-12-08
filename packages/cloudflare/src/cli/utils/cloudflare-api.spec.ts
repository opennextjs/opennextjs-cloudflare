import logger from "@opennextjs/aws/logger.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { CloudflareAPIError, cloudflareFetch, cloudflareFetchPages } from "./cloudflare-api.js";

const auth = { apiToken: "test-token" };

const fetchMock = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>();

function jsonResponse(body: unknown, init: ResponseInit = {}) {
	return new Response(JSON.stringify(body), init);
}

function success(result: unknown, resultInfo?: unknown) {
	return jsonResponse({ success: true, errors: [], result, result_info: resultInfo });
}

function failure(status: number, errors = [{ code: 10000, message: "error" }], headers?: HeadersInit) {
	return jsonResponse({ success: false, errors, result: null }, { status, headers });
}

/** Returns the settled result of `promise`, without letting it reject unhandled. */
function capture<T>(promise: Promise<T>) {
	return promise.then(
		(value) => ({ value }),
		(error: unknown) => ({ error })
	);
}

/** Runs all the fake timers and returns the settled result of `promise`. */
async function settle<T>(promise: Promise<T>) {
	const result = capture(promise);
	await vi.runAllTimersAsync();
	return result;
}

describe("cloudflareFetch", () => {
	beforeEach(() => {
		// HTTP dates have a precision of one second
		vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
		vi.stubGlobal("fetch", fetchMock);
		vi.spyOn(logger, "info").mockImplementation(() => {});
		vi.spyOn(logger, "debug").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		fetchMock.mockReset();
	});

	test("sends an authenticated request and returns the result", async () => {
		fetchMock.mockResolvedValue(success({ id: "bucket" }));

		await expect(
			cloudflareFetch("/accounts/acc/r2/buckets", {
				auth,
				method: "POST",
				body: { name: "bucket" },
				headers: { "cf-r2-jurisdiction": "eu", "x-unset": undefined },
			})
		).resolves.toEqual({ id: "bucket" });

		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url.toString()).toBe("https://api.cloudflare.com/client/v4/accounts/acc/r2/buckets");
		expect(init.method).toBe("POST");
		expect(init.body).toBe(JSON.stringify({ name: "bucket" }));
		expect(init.headers).toEqual({
			Accept: "application/json",
			"Accept-Encoding": "identity",
			Authorization: "Bearer test-token",
			"Content-Type": "application/json",
			"cf-r2-jurisdiction": "eu",
		});
		expect(init.signal).toBeInstanceOf(AbortSignal);
	});

	test("authenticates with an API key and email", async () => {
		fetchMock.mockResolvedValue(success({}));

		await cloudflareFetch("/accounts", { auth: { apiKey: "test-key", apiEmail: "test@example.com" } });

		expect(fetchMock.mock.calls[0]![1].headers).toEqual({
			Accept: "application/json",
			"Accept-Encoding": "identity",
			"X-Auth-Key": "test-key",
			"X-Auth-Email": "test@example.com",
		});
	});

	test("uses CLOUDFLARE_BASE_URL", async () => {
		vi.stubEnv("CLOUDFLARE_BASE_URL", "https://api.example.com/client/v4/");
		fetchMock.mockResolvedValue(success({}));

		await cloudflareFetch("/accounts", { auth });

		expect(fetchMock.mock.calls[0]![0].toString()).toBe("https://api.example.com/client/v4/accounts");
	});

	test("fails immediately without retrying when CLOUDFLARE_BASE_URL is invalid", async () => {
		vi.stubEnv("CLOUDFLARE_BASE_URL", "not-a-valid-url");
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

		await expect(cloudflareFetch("/accounts", { auth })).rejects.toThrow(TypeError);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(setTimeoutSpy).not.toHaveBeenCalled();
	});

	test("throws an error with the status and codes of the response", async () => {
		fetchMock.mockResolvedValue(
			failure(404, [{ code: 10006, message: "The specified bucket does not exist." }])
		);

		const { error } = (await settle(cloudflareFetch("/accounts/acc/r2/buckets/b", { auth }))) as {
			error: CloudflareAPIError;
		};

		expect(error).toBeInstanceOf(CloudflareAPIError);
		expect(error.status).toBe(404);
		expect(error.code).toBe(10006);
		expect(error.message).toBe(
			"Cloudflare API request failed with status 404: The specified bucket does not exist. [code: 10006]"
		);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test("throws when a successful status has `success: false`", async () => {
		fetchMock.mockResolvedValue(jsonResponse({ success: false, errors: [{ code: 1, message: "nope" }] }));

		const { error } = (await settle(cloudflareFetch("/accounts", { auth }))) as { error: CloudflareAPIError };

		expect(error.status).toBe(200);
		expect(error.code).toBe(1);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test("does not crash or retry when `errors` is null on a non-retryable response", async () => {
		fetchMock.mockResolvedValue(
			jsonResponse({ success: false, errors: null, result: null }, { status: 400 })
		);

		const { error } = (await settle(cloudflareFetch("/accounts", { auth }))) as { error: CloudflareAPIError };

		expect(error).toBeInstanceOf(CloudflareAPIError);
		expect(error.status).toBe(400);
		expect(error.errors).toEqual([]);
		expect(error.code).toBeUndefined();
		expect(error.message).toBe("Cloudflare API request failed with status 400: no error details");
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test.each([
		["a 500 response", () => failure(500)],
		["a 502 response with no JSON body", () => new Response("Bad Gateway", { status: 502 })],
		["a 408 response", () => failure(408)],
		["a 429 response", () => failure(429)],
		["a body that is not JSON", () => new Response("<html>", { status: 200 })],
		["a JSON null body", () => jsonResponse(null, { status: 200 })],
	])("retries %s", async (_, response) => {
		fetchMock.mockResolvedValueOnce(response()).mockResolvedValueOnce(success("ok"));

		expect(await settle(cloudflareFetch("/accounts", { auth }))).toEqual({ value: "ok" });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	test.each([
		["a network error", new TypeError("fetch failed")],
		["a timeout", new DOMException("The operation was aborted due to timeout", "TimeoutError")],
	])("retries %s", async (_, error) => {
		fetchMock.mockRejectedValueOnce(error).mockResolvedValueOnce(success("ok"));

		expect(await settle(cloudflareFetch("/accounts", { auth }))).toEqual({ value: "ok" });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	test.each([
		["a body stream timeout", 200, () => new DOMException("Timed out reading body", "TimeoutError")],
		["a body stream network error", 200, () => new TypeError("terminated")],
		["a body stream network error", 400, () => new TypeError("terminated")],
	])("retries and preserves %s on a %i response", async (_, status, createError) => {
		fetchMock.mockImplementation(
			async () =>
				({
					ok: status < 400,
					status,
					headers: new Headers(),
					json: () => Promise.reject(createError()),
				}) as unknown as Response
		);

		const { error } = (await settle(cloudflareFetch("/accounts", { auth }))) as { error: Error };

		expect(error).not.toBeInstanceOf(CloudflareAPIError);
		expect(error.name).toBe(createError().name);
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	test.each([400, 401, 403, 404, 409])("does not retry a %i response", async (status) => {
		fetchMock.mockResolvedValue(failure(status));

		const { error } = (await settle(cloudflareFetch("/accounts", { auth }))) as { error: CloudflareAPIError };

		expect(error.status).toBe(status);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test("makes at most 3 attempts", async () => {
		fetchMock.mockImplementation(async () => failure(503));

		const { error } = (await settle(cloudflareFetch("/accounts", { auth }))) as { error: CloudflareAPIError };

		expect(error.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	test("backs off exponentially between attempts", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		fetchMock.mockImplementation(async () => failure(503));

		const result = capture(cloudflareFetch("/accounts", { auth }));
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(499);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(999);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchMock).toHaveBeenCalledTimes(3);
		await result;
	});

	test("waits at least 1 second before retrying a 429 response", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		fetchMock.mockResolvedValueOnce(failure(429)).mockResolvedValueOnce(success("ok"));

		const result = capture(cloudflareFetch("/accounts", { auth }));
		await vi.advanceTimersByTimeAsync(999);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(await result).toEqual({ value: "ok" });
	});

	test.each([
		["seconds", () => "3"],
		["a date", () => new Date(Date.now() + 3000).toUTCString()],
	])("waits for Retry-After given in %s", async (_, retryAfter) => {
		fetchMock
			.mockResolvedValueOnce(failure(429, undefined, { "Retry-After": retryAfter() }))
			.mockResolvedValueOnce(success("ok"));

		const result = capture(cloudflareFetch("/accounts", { auth }));
		await vi.advanceTimersByTimeAsync(2999);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(await result).toEqual({ value: "ok" });
	});

	test("fails without retrying when Retry-After is longer than a minute", async () => {
		fetchMock.mockResolvedValue(failure(429, undefined, { "Retry-After": "120" }));

		const { error } = (await settle(cloudflareFetch("/accounts", { auth }))) as { error: CloudflareAPIError };

		expect(error.status).toBe(429);
		expect(error.retryAfterMs).toBe(120_000);
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(logger.info).not.toHaveBeenCalled();
	});

	test("logs info when waiting on Retry-After and debug on other retries", async () => {
		fetchMock
			.mockResolvedValueOnce(failure(429, undefined, { "Retry-After": "3" }))
			.mockResolvedValueOnce(failure(503))
			.mockResolvedValueOnce(success("ok"));

		expect(await settle(cloudflareFetch("/accounts", { auth }))).toEqual({ value: "ok" });
		expect(logger.info).toHaveBeenCalledWith(
			'Received a "Retry-After" header from the Cloudflare API. Waiting 3 second(s) before retrying...'
		);
		expect(logger.debug).toHaveBeenCalledWith(
			expect.stringContaining("Retrying Cloudflare API request (attempt 3/3) after error:")
		);
	});
});

describe("cloudflareFetchPages", () => {
	beforeEach(() => {
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		fetchMock.mockReset();
	});

	async function collect<T>(iterable: AsyncIterable<T>) {
		const items: T[] = [];
		for await (const item of iterable) {
			items.push(item);
		}
		return items;
	}

	test("requests pages until an empty page", async () => {
		fetchMock
			.mockResolvedValueOnce(success({ items: [1, 2] }))
			.mockResolvedValueOnce(success({ items: [3] }))
			.mockResolvedValueOnce(success({ items: [] }));

		const items = await collect(
			cloudflareFetchPages("/versions", (result: { items: number[] }) => result.items, { auth })
		);

		expect(items).toEqual([1, 2, 3]);
		expect(fetchMock.mock.calls.map(([url]) => url.searchParams.get("page"))).toEqual(["1", "2", "3"]);
	});

	test("stops at the last page given by `result_info.total_pages`", async () => {
		fetchMock
			.mockResolvedValueOnce(success([{ id: "a" }], { page: 1, total_pages: 2 }))
			.mockResolvedValueOnce(success([{ id: "b" }], { page: 2, total_pages: 2 }));

		const items = await collect(
			cloudflareFetchPages("/accounts", (result: { id: string }[]) => result, { auth })
		);

		expect(items).toEqual([{ id: "a" }, { id: "b" }]);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	test("does not request more pages once the caller stops iterating", async () => {
		fetchMock.mockResolvedValue(success({ items: [1, 2] }));

		for await (const item of cloudflareFetchPages(
			"/versions",
			(result: { items: number[] }) => result.items,
			{
				auth,
			}
		)) {
			if (item === 1) {
				break;
			}
		}

		expect(fetchMock).toHaveBeenCalledOnce();
	});
});
