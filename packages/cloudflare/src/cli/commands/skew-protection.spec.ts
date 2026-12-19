import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { CURRENT_VERSION_ID, DEPLOYMENT_MAPPING_ENV_NAME } from "../templates/skew-protection.js";
import { getDeploymentMapping, listWorkerVersions, updateDeploymentMapping } from "./skew-protection.js";

const fetchMock = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>();

vi.mock("@opennextjs/aws/adapters/config/util.js", () => ({
	loadConfig: vi.fn(() => ({ deploymentId: "deployment-id" })),
}));

/** Responds to version list requests with `versions` on the first page and an empty second page. */
function mockVersionList(versions: unknown[]) {
	fetchMock.mockImplementation(async (url) =>
		Response.json({
			success: true,
			result: { items: url.searchParams.get("page") === "1" ? versions : [] },
		})
	);
}

describe("skew protection", () => {
	beforeEach(() => {
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		fetchMock.mockReset();
	});

	describe("getDeploymentMapping", () => {
		beforeEach(() => {
			vi.stubEnv("CF_WORKER_NAME", "worker-name");
			vi.stubEnv("CF_PREVIEW_DOMAIN", "example.workers.dev");
			vi.stubEnv("CF_WORKERS_SCRIPTS_API_TOKEN", "test-token");
			vi.stubEnv("CF_ACCOUNT_ID", "test-account-id");
		});

		afterEach(() => {
			vi.unstubAllEnvs();
		});

		test("disables response compression for worker version requests", async () => {
			mockVersionList([]);

			await expect(
				getDeploymentMapping(
					{ appBuildOutputPath: "/tmp/app" } as never,
					{ cloudflare: { skewProtection: { enabled: true } } },
					{}
				)
			).resolves.toEqual({ "deployment-id": CURRENT_VERSION_ID });

			const [url, init] = fetchMock.mock.calls[0]!;
			expect(url.toString()).toBe(
				"https://api.cloudflare.com/client/v4/accounts/test-account-id/workers/scripts/worker-name/versions?page=1"
			);
			expect(init.headers).toMatchObject({
				Authorization: "Bearer test-token",
				"Accept-Encoding": "identity",
			});
		});

		test("reads the existing mapping from the latest version", async () => {
			const now = Date.now();
			fetchMock.mockImplementation(async (url) => {
				if (url.pathname.endsWith("/versions")) {
					return Response.json({
						success: true,
						result: {
							items:
								url.searchParams.get("page") === "1"
									? [{ id: "v1", metadata: { created_on: new Date(now).toISOString() } }]
									: [],
						},
					});
				}
				return Response.json({
					success: true,
					result: {
						resources: {
							bindings: [
								{ name: "OTHER", type: "plain_text", text: "{}" },
								{
									name: DEPLOYMENT_MAPPING_ENV_NAME,
									type: "plain_text",
									text: JSON.stringify({ "previous-id": CURRENT_VERSION_ID }),
								},
							],
						},
					},
				});
			});

			await expect(
				getDeploymentMapping(
					{ appBuildOutputPath: "/tmp/app" } as never,
					{ cloudflare: { skewProtection: { enabled: true } } },
					{}
				)
			).resolves.toEqual({ "deployment-id": CURRENT_VERSION_ID, "previous-id": "v1" });

			expect(fetchMock.mock.calls.at(-1)![0].pathname).toBe(
				"/client/v4/accounts/test-account-id/workers/scripts/worker-name/versions/v1"
			);
		});

		const getMapping = () =>
			getDeploymentMapping(
				{ appBuildOutputPath: "/tmp/app" } as never,
				{ cloudflare: { skewProtection: { enabled: true } } },
				{}
			);

		function mockApiFailure(status: number, message: string, code = 10000) {
			fetchMock.mockResolvedValue(Response.json({ success: false, errors: [{ code, message }] }, { status }));
		}

		test("explains which token to check when listing Worker versions returns HTTP 401", async () => {
			mockApiFailure(401, "Authentication failed");

			await expect(getMapping()).rejects.toThrow(
				"Skew protection could not read Worker versions (HTTP 401). Check that CF_WORKERS_SCRIPTS_API_TOKEN is valid and grants Workers Scripts:Read for CF_ACCOUNT_ID."
			);
		});

		test("explains which permission to check when reading a Worker version returns HTTP 403", async () => {
			const createdOn = new Date().toISOString();
			fetchMock.mockImplementation(async (url) => {
				if (url.pathname.endsWith("/versions")) {
					return Response.json({
						success: true,
						result: {
							items:
								url.searchParams.get("page") === "1"
									? [{ id: "previous", metadata: { created_on: createdOn } }]
									: [],
						},
					});
				}
				return Response.json(
					{ success: false, errors: [{ code: 10000, message: "Permission denied" }] },
					{ status: 403 }
				);
			});

			await expect(getMapping()).rejects.toThrow(
				"Skew protection could not read Worker versions (HTTP 403). Check that CF_WORKERS_SCRIPTS_API_TOKEN is valid and grants Workers Scripts:Read for CF_ACCOUNT_ID."
			);
		});

		test("handles HTTP 404 from listing Worker versions as a first deployment", async () => {
			mockApiFailure(404, "Worker not found", 10007);

			await expect(getMapping()).resolves.toEqual({ "deployment-id": CURRENT_VERSION_ID });
			expect(fetchMock).toHaveBeenCalledOnce();
		});

		test("preserves other Cloudflare API errors", async () => {
			mockApiFailure(400, "Bad request");

			await expect(getMapping()).rejects.toThrow(
				"Cloudflare API request failed with status 400: Bad request [code: 10000]"
			);
		});
	});

	describe("listWorkerVersions", () => {
		const options = { auth: { apiToken: "test-token" }, accountId: "accountId" };

		test("listWorkerVersions return versions ordered by time DESC", async () => {
			const now = Date.now();

			mockVersionList([
				{
					id: "HEAD",
					metadata: { created_on: new Date(now).toISOString() },
				},
				{
					id: "HEAD~2",
					metadata: { created_on: new Date(now - 2000).toISOString() },
				},
				{
					id: "HEAD~1",
					metadata: { created_on: new Date(now - 1000).toISOString() },
				},
			]);

			expect(await listWorkerVersions("scriptName", options)).toMatchObject([
				{
					createdOnMs: now,
					id: "HEAD",
				},
				{
					createdOnMs: now - 1000,
					id: "HEAD~1",
				},
				{
					createdOnMs: now - 2000,
					id: "HEAD~2",
				},
			]);
		});

		test("listWorkerVersions filters out non-upload-triggered versions", async () => {
			const now = Date.now();

			mockVersionList([
				{
					id: "secret-version",
					metadata: {
						created_on: new Date(now).toISOString(),
						annotations: { "workers/triggered_by": "secret" },
					},
				},
				{
					id: "upload-version",
					metadata: {
						created_on: new Date(now - 1000).toISOString(),
						annotations: { "workers/triggered_by": "upload" },
					},
				},
				{
					id: "version-upload",
					metadata: {
						created_on: new Date(now - 2000).toISOString(),
						annotations: { "workers/triggered_by": "version_upload" },
					},
				},
				{
					id: "legacy-no-annotation",
					metadata: { created_on: new Date(now - 3000).toISOString() },
				},
			]);

			expect(await listWorkerVersions("scriptName", options)).toMatchObject([
				{ id: "upload-version", createdOnMs: now - 1000 },
				{ id: "version-upload", createdOnMs: now - 2000 },
				{ id: "legacy-no-annotation", createdOnMs: now - 3000 },
			]);
		});

		test("listWorkerVersions returns [] when the newest versions are all secret-triggered", async () => {
			const now = Date.now();

			mockVersionList([
				{
					id: "secret-A",
					metadata: {
						created_on: new Date(now).toISOString(),
						annotations: { "workers/triggered_by": "secret" },
					},
				},
				{
					id: "secret-B",
					metadata: {
						created_on: new Date(now - 1000).toISOString(),
						annotations: { "workers/triggered_by": "secret" },
					},
				},
			]);

			expect(await listWorkerVersions("scriptName", options)).toEqual([]);
		});

		test("listWorkerVersions returns [] when the worker has never been deployed", async () => {
			fetchMock.mockResolvedValue(
				Response.json(
					{ success: false, errors: [{ code: 10007, message: "This Worker does not exist." }] },
					{ status: 404 }
				)
			);

			expect(await listWorkerVersions("scriptName", options)).toEqual([]);
		});

		test("listWorkerVersions throws other API errors", async () => {
			fetchMock.mockResolvedValue(
				Response.json(
					{ success: false, errors: [{ code: 10000, message: "Authentication error" }] },
					{ status: 403 }
				)
			);

			await expect(listWorkerVersions("scriptName", options)).rejects.toThrow(
				"Cloudflare API request failed with status 403: Authentication error [code: 10000]"
			);
		});

		test("encodes dynamic path segments in worker version requests", async () => {
			mockVersionList([]);

			await listWorkerVersions("my/worker?name", {
				auth: { apiToken: "test-token" },
				accountId: "acc/id",
			});

			expect(fetchMock.mock.calls[0]![0].pathname).toBe(
				"/client/v4/accounts/acc%2Fid/workers/scripts/my%2Fworker%3Fname/versions"
			);
		});
	});
});

describe("updateDeploymentMapping", () => {
	test("Update", () => {
		const mapping = {
			N: CURRENT_VERSION_ID,
			"N-1": "vN-1",
			"N-2": "vN-2",
		};
		const versions = [{ id: "vN" }, { id: "vN-1" }]; // "vN-2" is deleted
		expect(updateDeploymentMapping(mapping, versions, "N+1")).toMatchObject({
			"N+1": CURRENT_VERSION_ID,
			N: "vN",
			"N-1": "vN-1",
		});
	});
});
