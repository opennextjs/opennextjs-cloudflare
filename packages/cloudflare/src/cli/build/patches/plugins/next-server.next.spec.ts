/**
 * Runs the `next-server.js` patches against the real files of the Next.js versions installed in the examples.
 *
 * `next-server.spec.ts` uses frozen snippets, it keeps passing when Next changes its code and
 * the rules silently stop matching.
 */
import fs from "node:fs";
import path from "node:path";

import { compareSemver } from "@opennextjs/aws/build/helper.js";
import { applyRule, parseCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import { describe, expect, it } from "vitest";

import { getInstalledNextPackages } from "../../utils/test-patch.js";
import { disableMiddlewareConfigRule, disableNodeMiddlewareRule } from "./next-server.js";

describe.each(getInstalledNextPackages())("patchNextServer on next@$version", (next) => {
	const code = fs.readFileSync(path.join(next.dir, "dist/server/next-server.js"), "utf-8");
	// `getMiddlewareConfig` was added in Next 16.5
	const hasMiddlewareConfig = compareSemver(next.version, ">=", "16.5.0");

	it("disables the node middleware", () => {
		expect(applyRule(disableNodeMiddlewareRule, parseCode(code)).edits).toHaveLength(1);
	});

	it(`${hasMiddlewareConfig ? "disables" : "has no"} getMiddlewareConfig`, () => {
		const { edits } = applyRule(disableMiddlewareConfigRule, parseCode(code));
		expect(edits).toHaveLength(hasMiddlewareConfig ? 1 : 0);
	});
});
