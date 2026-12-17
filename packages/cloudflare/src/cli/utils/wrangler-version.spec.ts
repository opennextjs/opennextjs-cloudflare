import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import { MIN_WRANGLER_VERSION } from "./wrangler-version.js";

describe("MIN_WRANGLER_VERSION", () => {
	test("matches the wrangler catalog entry used as the peer dependency", () => {
		const workspace = readFileSync(join(import.meta.dirname, "../../../../../pnpm-workspace.yaml"), "utf8");
		const catalogVersion = workspace.match(/^\s+wrangler:\s*(\S+)\s*$/m)?.[1];

		expect(catalogVersion).toBe(`^${MIN_WRANGLER_VERSION}`);
	});
});
