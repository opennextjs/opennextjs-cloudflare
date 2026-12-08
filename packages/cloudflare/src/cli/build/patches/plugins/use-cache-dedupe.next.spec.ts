/**
 * Runs the patch against the real files of the Next.js versions installed in the examples.
 *
 * `use-cache-dedupe.spec.ts` uses frozen snippets, it keeps passing when Next changes its code and
 * the rule silently stops matching.
 */
import path from "node:path";

import { applyRule, parseCode, patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import { isVersionInRange } from "@opennextjs/aws/build/patch/codePatcher.js";
import { getNextFilesToPatch } from "@opennextjs/aws/build/patch/testUtils.js";
import { describe, expect, it } from "vitest";

import { getInstalledNextPackages } from "../../utils/test-patch.js";
import { patchUseCacheCrossRequestDedupe, skipCrossRequestDedupeRule } from "./use-cache-dedupe.js";

describe.each(getInstalledNextPackages())("patchUseCacheCrossRequestDedupe on next@$version", (next) => {
	const files = getNextFilesToPatch(next, patchUseCacheCrossRequestDedupe);
	const hasCrossRequestDedupe = patchUseCacheCrossRequestDedupe.patches.some(({ versions }) =>
		isVersionInRange(next.version, versions)
	);

	it.runIf(hasCrossRequestDedupe)("selects the use-cache-wrapper files", () => {
		expect(files.map(({ name }) => name).sort()).toEqual([
			path.normalize("dist/esm/server/use-cache/use-cache-wrapper.js"),
			path.normalize("dist/server/use-cache/use-cache-wrapper.js"),
		]);
	});

	it.runIf(hasCrossRequestDedupe)("sets skipCrossRequestDedupe to true exactly once", () => {
		for (const { code } of files) {
			expect(applyRule(skipCrossRequestDedupeRule, parseCode(code)).matches).toHaveLength(1);

			const patched = patchCode(code, skipCrossRequestDedupeRule);
			expect(patched).toContain("const skipCrossRequestDedupe = true;");
			// The patched code must not match again.
			expect(applyRule(skipCrossRequestDedupeRule, parseCode(patched)).matches).toHaveLength(0);
		}
	});

	it.skipIf(hasCrossRequestDedupe)("selects no file before Next.js 16.3", () => {
		expect(files).toEqual([]);
	});
});
