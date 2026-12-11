import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { CURRENT_VERSION_ID, DEPLOYMENT_MAPPING_ENV_NAME } from "./skew-protection.js";

describe("maybeGetSkewProtectionResponse", () => {
	const fetchMock = vi.fn<(request: Request) => Promise<Response>>(async () => new Response());

	beforeEach(() => {
		// The mapping is cached at module level, so each test imports a fresh module.
		vi.resetModules();
		vi.stubGlobal("__SKEW_PROTECTION_ENABLED__", true);
		vi.stubGlobal("fetch", fetchMock);
		vi.stubEnv("DEPLOYMENT_ID", "dpl-current");
		vi.stubEnv("CF_WORKER_NAME", "worker");
		vi.stubEnv("CF_PREVIEW_DOMAIN", "preview");
		vi.stubEnv(
			DEPLOYMENT_MAPPING_ENV_NAME,
			JSON.stringify({ "dpl-current": CURRENT_VERSION_ID, "dpl-old": "abcd1234-5678" })
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		fetchMock.mockClear();
	});

	async function getResponse(deploymentId: string) {
		const { maybeGetSkewProtectionResponse } = await import("./skew-protection.js");
		return maybeGetSkewProtectionResponse(new Request(`https://example.com/page?dpl=${deploymentId}`));
	}

	test.each(["preview", "preview.workers.dev"])(
		"routes a known deployment to the preview URL of its version when CF_PREVIEW_DOMAIN is %s",
		async (previewDomain) => {
			vi.stubEnv("CF_PREVIEW_DOMAIN", previewDomain);

			await getResponse("dpl-old");

			expect(fetchMock).toHaveBeenCalledOnce();
			expect(new URL(fetchMock.mock.calls[0]![0].url).hostname).toBe("abcd1234-worker.preview.workers.dev");
		}
	);

	test.each(["dpl-current", "dpl-unknown", "constructor", "__proto__", "toString", "hasOwnProperty"])(
		"serves the current version for %s",
		async (deploymentId) => {
			expect(await getResponse(deploymentId)).toBeUndefined();
			expect(fetchMock).not.toHaveBeenCalled();
		}
	);
});
