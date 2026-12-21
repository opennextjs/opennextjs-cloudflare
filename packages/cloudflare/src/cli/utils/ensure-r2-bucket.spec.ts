import logger from "@opennextjs/aws/logger.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runWrangler } from "../commands/utils/run-wrangler.js";
import { askAccountSelection } from "./ask-account-selection.js";
import { ensureR2Bucket } from "./ensure-r2-bucket.js";
import { isNonInteractiveOrCI } from "./is-interactive.js";

const fetchMock = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>();

vi.mock("@opennextjs/aws/build/helper.js", () => ({
	findPackagerAndRoot: vi.fn(() => ({ packager: "pnpm", root: "/tmp" })),
}));

vi.mock("../commands/utils/run-wrangler.js", () => ({
	runWrangler: vi.fn(),
}));

vi.mock("./ask-account-selection.js", () => ({
	askAccountSelection: vi.fn(),
}));

vi.mock("@opennextjs/aws/logger.js", () => ({
	default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock("./is-interactive.js", () => ({
	isNonInteractiveOrCI: vi.fn(() => false),
}));

function success(result: unknown) {
	return Response.json({ success: true, errors: [], result });
}

function failure(status: number, message: string) {
	return Response.json({ success: false, errors: [{ code: 10000, message }], result: null }, { status });
}

function mockAccounts(accounts: { id: string; name: string }[]) {
	fetchMock.mockImplementation(async (url) =>
		url.pathname.endsWith("/accounts")
			? Response.json({
					success: true,
					result: url.searchParams.get("page") === "1" ? accounts : [],
				})
			: success({})
	);
}

function mockToken() {
	vi.mocked(runWrangler).mockReturnValue({
		success: true,
		stdout: JSON.stringify({ type: "api_token", token: "test-token" }),
		stderr: "",
	});
}

describe("ensureR2Bucket", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(isNonInteractiveOrCI).mockReturnValue(false);
		vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "test-account-id");
		vi.stubEnv("CF_ACCOUNT_ID", "");
		vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
		vi.stubEnv("CLOUDFLARE_API_KEY", "");
		vi.stubEnv("CLOUDFLARE_EMAIL", "");
		vi.stubGlobal("fetch", fetchMock);
		fetchMock.mockImplementation(async () => success({}));
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		fetchMock.mockReset();
	});

	it("disables response compression when authenticating with a token", async () => {
		mockToken();

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toEqual({
			success: true,
			bucketName: "test-bucket",
		});
		expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({
			Authorization: "Bearer test-token",
			"Accept-Encoding": "identity",
		});
	});

	it("disables response compression when authenticating with an API key", async () => {
		vi.mocked(runWrangler).mockReturnValue({
			success: true,
			stdout: JSON.stringify({ type: "api_key", key: "test-key", email: "test@example.com" }),
			stderr: "",
		});

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toEqual({
			success: true,
			bucketName: "test-bucket",
		});
		expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({
			"X-Auth-Key": "test-key",
			"X-Auth-Email": "test@example.com",
			"Accept-Encoding": "identity",
		});
	});

	it("does not create a bucket that exists", async () => {
		mockToken();

		await expect(ensureR2Bucket("/tmp/app", "test-bucket", "eu")).resolves.toEqual({
			success: true,
			bucketName: "test-bucket",
		});
		expect(fetchMock).toHaveBeenCalledOnce();
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url.toString()).toBe(
			"https://api.cloudflare.com/client/v4/accounts/test-account-id/r2/buckets/test-bucket"
		);
		expect(init.method).toBe("GET");
		expect(init.headers).toMatchObject({ "cf-r2-jurisdiction": "eu" });
	});

	it("creates a bucket that does not exist", async () => {
		mockToken();
		fetchMock.mockResolvedValueOnce(failure(404, "The specified bucket does not exist."));

		await expect(ensureR2Bucket("/tmp/app", "test-bucket", "eu")).resolves.toEqual({
			success: true,
			bucketName: "test-bucket",
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
		const [url, init] = fetchMock.mock.calls[1]!;
		expect(url.toString()).toBe("https://api.cloudflare.com/client/v4/accounts/test-account-id/r2/buckets");
		expect(init.method).toBe("POST");
		expect(init.body).toBe(JSON.stringify({ name: "test-bucket" }));
		expect(init.headers).toMatchObject({ "cf-r2-jurisdiction": "eu" });
	});

	it("does not send the jurisdiction header without a jurisdiction", async () => {
		mockToken();

		await ensureR2Bucket("/tmp/app", "test-bucket");

		expect(fetchMock.mock.calls[0]![1].headers).not.toHaveProperty("cf-r2-jurisdiction");
	});

	it("reports an error other than a missing bucket", async () => {
		mockToken();
		fetchMock.mockResolvedValueOnce(failure(403, "Authentication error"));

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toEqual({
			success: false,
			error:
				"Failed to check whether bucket exists: Cloudflare API request failed with status 403: Authentication error [code: 10000]",
		});
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it("uses the only account when no account id is set", async () => {
		vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
		vi.stubEnv("CF_ACCOUNT_ID", "");
		mockToken();
		fetchMock.mockImplementation(async (url) =>
			url.pathname.endsWith("/accounts")
				? Response.json({
						success: true,
						result: url.searchParams.get("page") === "1" ? [{ id: "only-account", name: "Only" }] : [],
					})
				: success({})
		);

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toEqual({
			success: true,
			bucketName: "test-bucket",
		});
		expect(askAccountSelection).not.toHaveBeenCalled();
		expect(fetchMock.mock.calls.at(-1)![0].pathname).toBe(
			"/client/v4/accounts/only-account/r2/buckets/test-bucket"
		);
	});

	it("encodes dynamic path segments in bucket requests", async () => {
		vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acc/id");
		mockToken();
		fetchMock.mockResolvedValueOnce(failure(404, "The specified bucket does not exist."));

		await expect(ensureR2Bucket("/tmp/app", "my/bucket?name")).resolves.toEqual({
			success: true,
			bucketName: "my/bucket?name",
		});

		expect(fetchMock.mock.calls[0]![0].pathname).toBe(
			"/client/v4/accounts/acc%2Fid/r2/buckets/my%2Fbucket%3Fname"
		);
		expect(fetchMock.mock.calls[1]![0].pathname).toBe("/client/v4/accounts/acc%2Fid/r2/buckets");
	});

	it("uses CLOUDFLARE_API_TOKEN without spawning wrangler", async () => {
		vi.stubEnv("CLOUDFLARE_API_TOKEN", "env-token");

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toEqual({
			success: true,
			bucketName: "test-bucket",
		});
		expect(runWrangler).not.toHaveBeenCalled();
		expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({ Authorization: "Bearer env-token" });
	});

	it("uses CLOUDFLARE_API_KEY and CLOUDFLARE_EMAIL without spawning wrangler", async () => {
		vi.stubEnv("CLOUDFLARE_API_KEY", "env-key");
		vi.stubEnv("CLOUDFLARE_EMAIL", "env@example.com");

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toEqual({
			success: true,
			bucketName: "test-bucket",
		});
		expect(runWrangler).not.toHaveBeenCalled();
		expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({
			"X-Auth-Key": "env-key",
			"X-Auth-Email": "env@example.com",
		});
	});

	it("prefers the global API key and email over the API token, like wrangler", async () => {
		vi.stubEnv("CLOUDFLARE_API_TOKEN", "env-token");
		vi.stubEnv("CLOUDFLARE_API_KEY", "env-key");
		vi.stubEnv("CLOUDFLARE_EMAIL", "env@example.com");

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toEqual({
			success: true,
			bucketName: "test-bucket",
		});
		expect(runWrangler).not.toHaveBeenCalled();
		expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({
			"X-Auth-Key": "env-key",
			"X-Auth-Email": "env@example.com",
		});
		expect(fetchMock.mock.calls[0]![1].headers).not.toHaveProperty("Authorization");
	});

	it("falls back to `wrangler login` and logs at debug level when wrangler prints nothing (interactive)", async () => {
		vi.mocked(runWrangler)
			.mockReturnValueOnce({ success: true, stdout: "", stderr: "" })
			.mockReturnValueOnce({ success: true, stdout: "", stderr: "" })
			.mockReturnValueOnce({
				success: true,
				stdout: JSON.stringify({ type: "oauth", token: "login-token" }),
				stderr: "",
			});

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toEqual({
			success: true,
			bucketName: "test-bucket",
		});
		expect(runWrangler).toHaveBeenCalledWith(expect.anything(), ["login"], expect.anything());
		expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("printed nothing"));
		expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({ Authorization: "Bearer login-token" });
	});

	it("does not run `wrangler login` and logs an error in non-interactive environments", async () => {
		vi.mocked(runWrangler).mockReturnValue({ success: true, stdout: "", stderr: "" });
		vi.mocked(isNonInteractiveOrCI).mockReturnValue(true);

		const result = await ensureR2Bucket("/tmp/app", "test-bucket");

		expect(result).toMatchObject({ success: false, error: expect.stringContaining("CLOUDFLARE_API_TOKEN") });
		expect(runWrangler).toHaveBeenCalledTimes(1);
		expect(runWrangler).not.toHaveBeenCalledWith(expect.anything(), ["login"], expect.anything());
		expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("CLOUDFLARE_API_TOKEN"));
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("does not leak the wrangler output when it is not valid JSON", async () => {
		vi.mocked(runWrangler).mockReturnValue({ success: true, stdout: "oops secret-token", stderr: "" });
		vi.mocked(isNonInteractiveOrCI).mockReturnValue(true);

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toMatchObject({ success: false });
		expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("as JSON"));
		for (const call of vi.mocked(logger.debug).mock.calls) {
			expect(String(call[0])).not.toContain("secret-token");
		}
	});

	it("does not leak the wrangler output when the command fails", async () => {
		vi.mocked(runWrangler).mockReturnValue({ success: false, stdout: "", stderr: "secret-token" });
		vi.mocked(isNonInteractiveOrCI).mockReturnValue(true);

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toMatchObject({ success: false });
		expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("failed"));
		for (const call of vi.mocked(logger.debug).mock.calls) {
			expect(String(call[0])).not.toContain("secret-token");
		}
	});

	it("does not prompt for an account in non-interactive environments", async () => {
		vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
		vi.stubEnv("CLOUDFLARE_API_TOKEN", "env-token");
		vi.mocked(isNonInteractiveOrCI).mockReturnValue(true);
		mockAccounts([
			{ id: "account-1", name: "Account 1" },
			{ id: "account-2", name: "Account 2" },
		]);

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toEqual({
			success: false,
			error: expect.stringContaining("CLOUDFLARE_ACCOUNT_ID"),
		});
		expect(askAccountSelection).not.toHaveBeenCalled();
	});

	it("prompts for an account in interactive environments", async () => {
		vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
		vi.stubEnv("CLOUDFLARE_API_TOKEN", "env-token");
		mockAccounts([
			{ id: "account-1", name: "Account 1" },
			{ id: "account-2", name: "Account 2" },
		]);
		vi.mocked(askAccountSelection).mockResolvedValue("account-2");

		await expect(ensureR2Bucket("/tmp/app", "test-bucket")).resolves.toEqual({
			success: true,
			bucketName: "test-bucket",
		});
		expect(fetchMock.mock.calls.at(-1)![0].pathname).toBe(
			"/client/v4/accounts/account-2/r2/buckets/test-bucket"
		);
	});
});
