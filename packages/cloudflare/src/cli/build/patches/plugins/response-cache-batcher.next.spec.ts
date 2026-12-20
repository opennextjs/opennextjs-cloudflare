/**
 * Runs the patch against the real files of the Next.js versions installed in the examples.
 *
 * `response-cache-batcher.spec.ts` uses frozen snippets, it keeps passing when Next changes its code
 * and the rule silently stops matching.
 */
import path from "node:path";

import { applyRule, parseCode, patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import { getNextFilesToPatch } from "@opennextjs/aws/build/patch/testUtils.js";
import { describe, expect, it } from "vitest";

import { getInstalledNextPackages } from "../../utils/test-patch.js";
import { patchResponseCacheBatcher, skipBatcherPendingJoinRule } from "./response-cache-batcher.js";

describe.each(getInstalledNextPackages())("patchResponseCacheBatcher on next@$version", (next) => {
	const files = getNextFilesToPatch(next, patchResponseCacheBatcher);
	const names = files.map(({ name }) => name);

	it("selects `lib/batcher.js` and the compiled server runtimes", () => {
		expect(names).toContain(path.normalize("dist/lib/batcher.js"));
		expect(names).toContain(path.normalize("dist/esm/lib/batcher.js"));
		expect(names).toContain(path.normalize("dist/compiled/next-server/app-page.runtime.prod.js"));
		expect(names).toContain(path.normalize("dist/compiled/next-server/app-page-turbo.runtime.prod.js"));
		expect(names).toContain(path.normalize("dist/compiled/next-server/pages.runtime.prod.js"));
		expect(names.some((name) => name.endsWith(".runtime.dev.js"))).toBe(false);
	});

	it("stops joining the pending promise exactly once per file", () => {
		for (const { code } of files) {
			expect(applyRule(skipBatcherPendingJoinRule, parseCode(code)).edits).toHaveLength(1);

			const patched = patchCode(code, skipBatcherPendingJoinRule);
			expect(patched).not.toMatch(/=\s*this\.pending\.get\(/);
			// The patched code must not match again.
			expect(applyRule(skipBatcherPendingJoinRule, parseCode(patched)).edits).toHaveLength(0);
		}
	});
});
