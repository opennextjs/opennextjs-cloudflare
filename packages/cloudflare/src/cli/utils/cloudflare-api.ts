/**
 * Minimal client for the few Cloudflare REST API calls made by the CLI.
 */

import logger from "@opennextjs/aws/logger.js";

const DEFAULT_BASE_URL = "https://api.cloudflare.com/client/v4";
const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 60_000;
const INITIAL_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 8_000;
const MIN_RATE_LIMIT_RETRY_DELAY_MS = 1_000;
// Fail fast rather than waiting for an unreasonable amount of time
const MAX_RETRY_AFTER_MS = 60_000;

export type CloudflareAuth = { apiToken: string } | { apiKey: string; apiEmail: string };

export type CloudflareRequestOptions = {
	auth: CloudflareAuth;
	method?: "GET" | "POST";
	query?: Record<string, string | number>;
	body?: unknown;
	headers?: Record<string, string | undefined>;
};

type CloudflareResponseError = { code: number; message: string };

type CloudflareResponse<T> = {
	success: boolean;
	errors?: CloudflareResponseError[];
	result: T;
	result_info?: { total_pages?: number };
};

export class CloudflareAPIError extends Error {
	constructor(
		/** HTTP status of the response */
		readonly status: number,
		/** Errors returned by the API */
		readonly errors: CloudflareResponseError[] = [],
		/** Delay requested by the `Retry-After` header */
		readonly retryAfterMs?: number,
		/** Whether the response body is not a valid JSON object */
		readonly invalidBody = false
	) {
		const details = errors.length
			? errors.map(({ code, message }) => `${message} [code: ${code}]`).join(", ")
			: invalidBody
				? "the response body is not a valid JSON object"
				: "no error details";
		super(`Cloudflare API request failed with status ${status}: ${details}`);
		this.name = "CloudflareAPIError";
	}

	/** Code of the first error returned by the API */
	get code(): number | undefined {
		return this.errors[0]?.code;
	}
}

/**
 * Sends a request to the Cloudflare API and returns its `result`.
 *
 * Network errors, timeouts, 408, 429 and 5xx responses, and invalid response bodies are retried.
 *
 * @param path API path, e.g. `/accounts`
 * @param options Request options
 * @returns The `result` of the response
 * @throws {TypeError} When `CLOUDFLARE_BASE_URL` is invalid, `body` cannot be serialized, or a network error persists
 * @throws {CloudflareAPIError} When the API returns an error
 */
export async function cloudflareFetch<T>(path: string, options: CloudflareRequestOptions): Promise<T> {
	const { result } = await request<T>(path, options);
	return result;
}

/**
 * Iterates over the items of a paginated Cloudflare API list.
 *
 * Requests pages starting at `page=1` until an empty page is returned or `result_info.total_pages` is reached.
 *
 * @param path API path, e.g. `/accounts`
 * @param getItems Returns the items of a page from its `result`
 * @param options Request options
 * @returns An async generator yielding items from each page
 * @throws {TypeError} When `CLOUDFLARE_BASE_URL` is invalid or a network error persists
 * @throws {CloudflareAPIError} When the API returns an error
 */
export async function* cloudflareFetchPages<R, T>(
	path: string,
	getItems: (result: R) => T[] | undefined,
	options: CloudflareRequestOptions
): AsyncGenerator<T> {
	for (let page = 1; ; page++) {
		const { result, result_info } = await request<R>(path, {
			...options,
			query: { ...options.query, page },
		});
		const items = getItems(result) ?? [];

		yield* items;

		const totalPages = result_info?.total_pages;
		if (items.length === 0 || (totalPages !== undefined && page >= totalPages)) {
			return;
		}
	}
}

/**
 * Prepares and sends a Cloudflare API request with retries.
 *
 * URL construction, headers, and JSON serialization run before the retry loop so
 * deterministic configuration or serialization errors fail immediately.
 *
 * @param path API path, e.g. `/accounts`
 * @param options Request options
 * @returns The parsed Cloudflare API response envelope
 * @throws {TypeError} When `CLOUDFLARE_BASE_URL` is invalid, `body` cannot be serialized, or a network error persists
 * @throws {CloudflareAPIError} When the API returns an error
 */
async function request<T>(path: string, options: CloudflareRequestOptions): Promise<CloudflareResponse<T>> {
	const { auth, method = "GET", query = {}, body, headers = {} } = options;
	const baseUrl = (process.env.CLOUDFLARE_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
	const url = new URL(`${baseUrl}${path}`);
	for (const [name, value] of Object.entries(query)) {
		url.searchParams.set(name, String(value));
	}

	const requestHeaders: Record<string, string> = {
		Accept: "application/json",
		// Compressed responses failed to decode (#1285, #1296)
		"Accept-Encoding": "identity",
		...("apiToken" in auth
			? { Authorization: `Bearer ${auth.apiToken}` }
			: { "X-Auth-Key": auth.apiKey, "X-Auth-Email": auth.apiEmail }),
		...(body === undefined ? {} : { "Content-Type": "application/json" }),
	};
	for (const [name, value] of Object.entries(headers)) {
		if (value !== undefined) {
			requestHeaders[name] = value;
		}
	}

	const init: RequestInit = {
		method,
		headers: requestHeaders,
		body: body === undefined ? undefined : JSON.stringify(body),
	};

	return withRetries(() => sendRequest<T>(url, init));
}

/**
 * Sends a single HTTP attempt to the Cloudflare API and validates its envelope.
 *
 * Transport and timeout errors while reading a 2xx body are rethrown so retries
 * and final failures preserve the underlying error.
 *
 * @param url Fully resolved request URL
 * @param init Fetch options excluding the per-attempt timeout signal
 * @returns The parsed Cloudflare API response envelope
 * @throws {CloudflareAPIError} When the response is non-OK, reports `success: false`, or has an invalid JSON body
 */
async function sendRequest<T>(url: URL, init: RequestInit): Promise<CloudflareResponse<T>> {
	const response = await fetch(url, {
		...init,
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});

	let responseBody: CloudflareResponse<T> | undefined;
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			responseBody = parsed as CloudflareResponse<T>;
		}
	} catch (error) {
		// Re-throw transport/timeout errors on 2xx responses so retries and final errors preserve the cause
		if (response.ok && !(error instanceof SyntaxError)) {
			throw error;
		}
	}

	if (!response.ok || !responseBody?.success) {
		throw new CloudflareAPIError(
			response.status,
			Array.isArray(responseBody?.errors) ? responseBody.errors : [],
			getRetryAfterMs(response.headers),
			responseBody === undefined
		);
	}

	return responseBody;
}

/**
 * Runs an async action up to `MAX_ATTEMPTS` times for retryable errors.
 *
 * Honors `Retry-After` delays up to `MAX_RETRY_AFTER_MS` and fails fast when a
 * longer wait is requested.
 *
 * @param action The request attempt to execute
 * @returns The result of the first successful attempt
 * @throws The last error once retries are exhausted or when an error is not retryable
 */
async function withRetries<T>(action: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await action();
		} catch (error) {
			if (attempt >= MAX_ATTEMPTS || !isRetryable(error)) {
				throw error;
			}

			const retryAfterMs = error instanceof CloudflareAPIError ? error.retryAfterMs : undefined;
			let waitMs: number;
			if (retryAfterMs !== undefined) {
				if (retryAfterMs > MAX_RETRY_AFTER_MS) {
					throw error;
				}
				waitMs = retryAfterMs;
				logger.info(
					`Received a "Retry-After" header from the Cloudflare API. Waiting ${Math.ceil(retryAfterMs / 1000)} second(s) before retrying...`
				);
			} else {
				waitMs = getBackoffMs(attempt, error);
				const reason = error instanceof Error ? error.message : String(error);
				logger.debug(
					`Retrying Cloudflare API request (attempt ${attempt + 1}/${MAX_ATTEMPTS}) after error: ${reason}`
				);
			}

			await new Promise((resolve) => setTimeout(resolve, waitMs));
		}
	}
}

/**
 * Determines whether a failed request attempt should be retried.
 *
 * Retries 408, 429, 5xx responses, invalid 2xx/3xx response bodies, `fetch` network errors,
 * and per-request timeouts.
 *
 * @param error Error thrown by an attempt
 * @returns `true` if the error is transient and retryable
 */
function isRetryable(error: unknown): boolean {
	if (error instanceof CloudflareAPIError) {
		const { status } = error;
		return status === 408 || status === 429 || status >= 500 || (error.invalidBody && status < 400);
	}

	// `fetch` throws a `TypeError` on network errors, and `AbortSignal.timeout()` a "TimeoutError"
	return error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError");
}

/**
 * Calculates exponential backoff delay with up to 25% jitter.
 *
 * Rate-limited (429) responses wait at least `MIN_RATE_LIMIT_RETRY_DELAY_MS`.
 *
 * @param attempt 1-based index of the failed attempt
 * @param error Error thrown by the failed attempt
 * @returns Delay in milliseconds before the next retry
 */
function getBackoffMs(attempt: number, error: unknown): number {
	const backoffMs =
		Math.min(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS) * (1 - Math.random() * 0.25);

	return error instanceof CloudflareAPIError && error.status === 429
		? Math.max(backoffMs, MIN_RATE_LIMIT_RETRY_DELAY_MS)
		: backoffMs;
}

/**
 * Parses the `Retry-After` header into a non-negative delay in milliseconds.
 *
 * Supports both delta-seconds and HTTP-date values.
 *
 * @param headers Response headers
 * @returns Delay in milliseconds, or `undefined` when absent or unparseable
 */
function getRetryAfterMs(headers: Headers): number | undefined {
	const retryAfter = headers.get("retry-after");
	if (!retryAfter) {
		return undefined;
	}

	const seconds = Number(retryAfter);
	if (Number.isFinite(seconds)) {
		return Math.max(seconds * 1000, 0);
	}

	const date = Date.parse(retryAfter);
	return Number.isNaN(date) ? undefined : Math.max(date - Date.now(), 0);
}
