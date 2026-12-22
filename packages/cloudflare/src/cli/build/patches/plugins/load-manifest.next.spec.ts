/**
 * Runs the `load-manifest.external.js` patch rules against the real Next.js versions
 * installed in the examples to catch upstream shape changes.
 */
import fs from "node:fs";
import path from "node:path";

import { applyRule, parseCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import { describe, expect, it } from "vitest";

import { getInstalledNextPackages } from "../../utils/test-patch.js";
import {
	createInlineManifestReadRule,
	getLoadManifestParamNames,
	parseInlinedManifestRule,
} from "./load-manifest.js";

describe.each(getInstalledNextPackages())("inlineLoadManifest rules on next@$version", (next) => {
	const code = fs.readFileSync(path.join(next.dir, "dist/server/load-manifest.external.js"), "utf-8");

	it("extracts shouldCache and skipParse parameters and patches readFileSync inside loadManifest", () => {
		const root = parseCode(code);
		const params = getLoadManifestParamNames(root);
		expect(params).toEqual({ shouldCacheParam: "shouldCache", skipParseParam: "skipParse" });
		const rule = createInlineManifestReadRule(params?.shouldCacheParam, params?.skipParseParam);
		expect(applyRule(rule, root).edits.length).toBeGreaterThanOrEqual(1);
	});

	it("guards JSON.parse inside loadManifest", () => {
		expect(applyRule(parseInlinedManifestRule, parseCode(code)).edits).toHaveLength(1);
	});
});
