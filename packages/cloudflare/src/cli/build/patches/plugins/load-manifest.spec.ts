import { join } from "node:path";

import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import { patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import mockFs from "mock-fs";
import { afterEach, describe, expect, test } from "vitest";

import {
	type FactoredObject,
	factorManifestValues,
	factorObjectValues,
	getEvalManifestRule,
	getOrCreateVarName,
} from "./load-manifest.js";

describe("getEvalManifestRule", () => {
	afterEach(() => mockFs.restore());

	const buildOpts = {
		outputDir: "/out",
		monorepoRoot: "/app",
		appBuildOutputPath: "/app",
	} as BuildOptions;
	const appDir = "/out/server-functions/default/.next/server/app";

	const clientModules = JSON.stringify({ "/app/src/components/Button.tsx": { id: "1", chunks: [] } });
	const rscModuleMapping = JSON.stringify({ "1": { "*": { id: "2", name: "*", chunks: [] } } });
	const edgeRscModuleMapping = JSON.stringify({ "3": { "*": { id: "4", name: "*", chunks: [] } } });

	// Shape emitted by Next.js for every app route, pages and route handlers alike.
	const makeManifest = (key: string) =>
		`globalThis.__RSC_MANIFEST=(globalThis.__RSC_MANIFEST||{});globalThis.__RSC_MANIFEST["${key}"]={"clientModules":${clientModules},"rscModuleMapping":${rscModuleMapping},"edgeRscModuleMapping":${edgeRscModuleMapping}};`;

	test("factors page and route handler manifests into shared variables", async () => {
		mockFs({
			[join(appDir, "page_client-reference-manifest.js")]: makeManifest("/page"),
			[join(appDir, "api/a/route_client-reference-manifest.js")]: makeManifest("/api/a/route"),
			[join(appDir, "api/b/route_client-reference-manifest.js")]: makeManifest("/api/b/route"),
		});

		const { fix } = await getEvalManifestRule(buildOpts);
		mockFs.restore();

		expect(fix).not.toContain("require(");
		for (const value of [clientModules, rscModuleMapping, edgeRscModuleMapping]) {
			// Each shared section is declared once and referenced by every manifest.
			expect(fix?.split(value)).toHaveLength(2);
		}
		for (const key of ["/page", "/api/a/route", "/api/b/route"]) {
			expect(fix).toContain(`globalThis.__RSC_MANIFEST["${key}"]={"clientModules": v`);
		}
	});

	test("generated evalManifest returns the original manifests", async () => {
		// A manifest that does not have the expected shape is inlined as-is.
		const unexpected = `globalThis.__RSC_MANIFEST=(globalThis.__RSC_MANIFEST||{});Object.assign(globalThis.__RSC_MANIFEST,{"/other/page":{"clientModules":${clientModules}}});`;
		const manifests = {
			"page_client-reference-manifest.js": makeManifest("/page"),
			"api/a/route_client-reference-manifest.js": makeManifest("/api/a/route"),
			"other/page_client-reference-manifest.js": unexpected,
		};
		mockFs(Object.fromEntries(Object.entries(manifests).map(([path, code]) => [join(appDir, path), code])));

		const rule = await getEvalManifestRule(buildOpts);
		mockFs.restore();
		const code = patchCode("function evalManifest(path, args) {}", rule);
		const evalManifest = new Function(`${code}\nreturn evalManifest;`)() as (path: string) => unknown;

		try {
			for (const [path, manifest] of Object.entries(manifests)) {
				globalThis.__RSC_MANIFEST = {};
				new Function(manifest)();
				const expected = globalThis.__RSC_MANIFEST;
				globalThis.__RSC_MANIFEST = {};
				expect(evalManifest(join(appDir, path))).toEqual({ __RSC_MANIFEST: expected });
			}
			expect(evalManifest(join(appDir, "missing/route_client-reference-manifest.js"))).toEqual({
				__RSC_MANIFEST: {},
			});
			expect(() => evalManifest("/unexpected.js")).toThrow("Unexpected evalManifest(/unexpected.js) call!");
		} finally {
			delete globalThis.__RSC_MANIFEST;
		}
	});
});

describe("getOrCreateVarName", () => {
	test("returns a variable name starting with 'v' followed by a 3-char prefix", () => {
		const prefixMap = new Map<string, string>();
		const varName = getOrCreateVarName("some-value-long-enough-for-hashing", prefixMap);
		expect(varName).toMatch(/^v[0-9a-f]{3}$/);
	});

	test("returns the same variable name for the same value", () => {
		const prefixMap = new Map<string, string>();
		const value = "some-value-long-enough-for-hashing";
		const first = getOrCreateVarName(value, prefixMap);
		const second = getOrCreateVarName(value, prefixMap);
		expect(second).toBe(first);
		expect(prefixMap.size).toBe(1);
	});

	test("returns different variable names for different values", () => {
		const prefixMap = new Map<string, string>();
		const a = getOrCreateVarName("value-a-that-is-long-enough-to-be-factored", prefixMap);
		const b = getOrCreateVarName("value-b-that-is-long-enough-to-be-factored", prefixMap);
		expect(a).not.toBe(b);
		expect(prefixMap.size).toBe(2);
	});

	// SHA1("test-value-135-padding-to-make-it-long") = 8aa7da...
	// SHA1("test-value-152-padding-to-make-it-long") = 8aae79...
	// Both share the 3-char prefix "8aa".
	test("lengthens the new entry on 3-char collision without renaming the first", () => {
		const prefixMap = new Map<string, string>();
		const first = getOrCreateVarName("test-value-135-padding-to-make-it-long", prefixMap);
		const second = getOrCreateVarName("test-value-152-padding-to-make-it-long", prefixMap);

		// The first entry keeps its short 3-char prefix.
		expect(first).toBe("v8aa");
		// The second entry gets a longer prefix to avoid collision.
		expect(second).toBe("v8aae");
		expect(prefixMap.size).toBe(2);
	});

	// SHA1("test-value-241-...") = 47b8f8...
	// SHA1("test-value-404-...") = 47b6fc...
	// SHA1("test-value-748-...") = 47bac4...
	// All three share the 3-char prefix "47b".
	test("handles three-way collision at 3-char prefix", () => {
		const prefixMap = new Map<string, string>();
		const first = getOrCreateVarName("test-value-241-padding-to-make-it-long", prefixMap);
		const second = getOrCreateVarName("test-value-404-padding-to-make-it-long", prefixMap);
		const third = getOrCreateVarName("test-value-748-padding-to-make-it-long", prefixMap);

		// First takes "47b".
		expect(first).toBe("v47b");
		// Second collides at "47b", gets "47b6".
		expect(second).toBe("v47b6");
		// Third collides at "47b" (taken by first), gets "47ba".
		expect(third).toBe("v47ba");
		expect(prefixMap.size).toBe(3);
	});

	test("handles collision that requires more than 4 chars to resolve", () => {
		const prefixMap = new Map<string, string>();
		const first = getOrCreateVarName("test-value-6841-padding-to-make-it-long", prefixMap); // 6cee…
		const second = getOrCreateVarName("test-value-179-padding-to-make-it-long", prefixMap); // 6ce8d…
		const third = getOrCreateVarName("test-value-548-padding-to-make-it-long", prefixMap); // 6ce83…

		expect(first).toBe("v6ce");
		expect(second).toBe("v6ce8");
		expect(third).toBe("v6ce83");
		expect(prefixMap.size).toBe(3);
	});

	test("updates prefixMap in place", () => {
		const prefixMap = new Map<string, string>();
		getOrCreateVarName("value-a-that-is-long-enough-to-be-factored", prefixMap);
		expect(prefixMap.size).toBe(1);
		const [prefix, fullHash] = [...prefixMap.entries()][0]!;
		expect(prefix).toHaveLength(3);
		expect(fullHash).toHaveLength(40);
	});
});

describe("factorManifestValues", () => {
	const makeManifest = (key: string, value: string) =>
		`globalThis.__RSC_MANIFEST["/page"] = { "${key}": ${value} };`;

	test("factors out large values into a variable", () => {
		const values = new Map<string, FactoredObject>();
		const prefixMap = new Map<string, string>();
		const largeValue = JSON.stringify({ a: "x".repeat(50) });
		const manifest = makeManifest("clientModules", largeValue);

		const result = factorManifestValues(manifest, values, prefixMap);

		// The manifest should reference a variable instead of the inline value.
		expect(result).not.toContain(largeValue);
		expect(values.size).toBe(1);
		const [varName, storedValue] = [...values.entries()][0]!;
		expect(varName).toMatch(/^v[0-9a-f]{3,}$/);
		expect(storedValue).toEqual({ source: largeValue, isEntryCssFiles: false });
		expect(result).toContain(varName);
		expect(prefixMap.size).toBe(1);
	});

	test("leaves small values untouched", () => {
		const values = new Map<string, FactoredObject>();
		const prefixMap = new Map<string, string>();
		const smallValue = '"small"';
		const manifest = makeManifest("clientModules", smallValue);

		const result = factorManifestValues(manifest, values, prefixMap);

		expect(result).toBe(manifest);
		expect(values.size).toBe(0);
		expect(prefixMap.size).toBe(0);
	});

	test("returns original manifest when key is not found", () => {
		const values = new Map<string, FactoredObject>();
		const prefixMap = new Map<string, string>();
		const manifest = makeManifest("customSection", JSON.stringify("x".repeat(50)));

		const result = factorManifestValues(manifest, values, prefixMap);

		expect(result).toBe(manifest);
		expect(values.size).toBe(0);
	});

	test("ignores matching keys outside the manifest assignment", () => {
		const values = new Map<string, FactoredObject>();
		const outside = JSON.stringify({ outside: "x".repeat(50) });
		const inside = JSON.stringify({ inside: "y".repeat(50) });
		const manifest = `const unrelated = { "clientModules": ${outside} };\n${makeManifest("clientModules", inside)}`;

		const result = factorManifestValues(manifest, values, new Map());

		expect(result).toContain(outside);
		expect(result).not.toContain(inside);
		expect([...values.values()]).toEqual([{ source: inside, isEntryCssFiles: false }]);
	});

	test("ignores nested keys with the same names as the top-level sections", () => {
		const values = new Map<string, FactoredObject>();
		const manifest = makeManifest("unrelated", JSON.stringify({ clientModules: { a: "x".repeat(50) } }));

		expect(factorManifestValues(manifest, values, new Map())).toBe(manifest);
		expect(values.size).toBe(0);
	});

	test("reuses variable name for identical values across manifests", () => {
		const values = new Map<string, FactoredObject>();
		const prefixMap = new Map<string, string>();
		const largeValue = JSON.stringify({ a: "x".repeat(50) });
		const manifest1 = makeManifest("clientModules", largeValue);
		const manifest2 = makeManifest("clientModules", largeValue);

		const result1 = factorManifestValues(manifest1, values, prefixMap);
		const result2 = factorManifestValues(manifest2, values, prefixMap);

		// Both should reference the same variable.
		const varName = [...values.keys()][0]!;
		expect(result1).toContain(varName);
		expect(result2).toContain(varName);
		// Only one entry in the values map (same content, same variable).
		expect(values.size).toBe(1);
		expect(prefixMap.size).toBe(1);
	});

	test.each([
		["entryCSSFiles", "clientModules"],
		["clientModules", "entryCSSFiles"],
	])("retains CSS metadata when %s and %s share a factored value", (firstKey, secondKey) => {
		const values = new Map<string, FactoredObject>();
		const prefixMap = new Map<string, string>();
		const source = JSON.stringify({ layout: [{ path: "static/chunks/layout.css", inlined: false }] });
		factorManifestValues(makeManifest(firstKey, source), values, prefixMap);
		factorManifestValues(makeManifest(secondKey, source), values, prefixMap);

		expect([...values.values()]).toEqual([{ source, isEntryCssFiles: true }]);
	});

	test("factors multiple keys without changing their order in the manifest", () => {
		const values = new Map<string, FactoredObject>();
		const prefixMap = new Map<string, string>();
		const largeA = JSON.stringify({ a: "a".repeat(50) });
		const largeB = JSON.stringify({ b: "b".repeat(50) });
		const manifest = `globalThis.__RSC_MANIFEST["/page"] = { "ssrModuleMapping": ${largeB}, "clientModules": ${largeA} };`;

		const result = factorManifestValues(manifest, values, prefixMap);

		const entries = [...values.entries()];
		expect(values.size).toBe(2);
		expect(prefixMap.size).toBe(2);
		const clientModules = entries.find(([, { source }]) => source === largeA)?.[0];
		const ssrModuleMapping = entries.find(([, { source }]) => source === largeB)?.[0];
		expect(clientModules).toBeDefined();
		expect(ssrModuleMapping).toBeDefined();
		expect(result).toBe(
			`globalThis.__RSC_MANIFEST["/page"] = { "ssrModuleMapping": ${ssrModuleMapping}, "clientModules": ${clientModules} };`
		);
	});
});

describe("factorObjectValues", () => {
	test("deduplicates repeated large chunks arrays", () => {
		const sharedVars = new Map<string, string>();
		const prefixMap = new Map<string, string>();
		const chunksArray = JSON.stringify(["chunk-a-long-name.js", "chunk-b-long-name.js"]);
		// Two entries with the same chunks array.
		const input = `{
			"mod1": { "id": "1", "chunks": ${chunksArray} },
			"mod2": { "id": "2", "chunks": ${chunksArray} }
		}`;

		const object = { source: input, isEntryCssFiles: false };
		factorObjectValues(new Map([["object", object]]), sharedVars, prefixMap);

		// The chunks array should be replaced by a variable reference.
		expect(sharedVars.size).toBe(1);
		const [varName, storedValue] = [...sharedVars.entries()][0]!;
		expect(varName).toMatch(/^v[0-9a-f]{3,}$/);
		expect(storedValue).toBe(chunksArray);
		// Both occurrences should use the same variable.
		const varOccurrences = object.source.split(varName).length - 1;
		expect(varOccurrences).toBe(2);
		expect(prefixMap.size).toBe(1);
	});

	test("skips small chunks arrays", () => {
		const sharedVars = new Map<string, string>();
		const prefixMap = new Map<string, string>();
		const input = `{
			"mod1": { "id": "1", "chunks": ["a"] }
		}`;

		const object = { source: input, isEntryCssFiles: false };
		factorObjectValues(new Map([["object", object]]), sharedVars, prefixMap);

		expect(object.source).toBe(input);
		expect(sharedVars.size).toBe(0);
		expect(prefixMap.size).toBe(0);
	});

	test("handles distinct chunks arrays with different variable names", () => {
		const sharedVars = new Map<string, string>();
		const prefixMap = new Map<string, string>();
		const chunksA = JSON.stringify(["chunk-alpha-long-name.js", "chunk-beta-long-name.js"]);
		const chunksB = JSON.stringify(["chunk-gamma-long-name.js", "chunk-delta-long-name.js"]);
		const input = `{
			"mod1": { "id": "1", "chunks": ${chunksA} },
			"mod2": { "id": "2", "chunks": ${chunksB} }
		}`;

		const object = { source: input, isEntryCssFiles: false };
		factorObjectValues(new Map([["object", object]]), sharedVars, prefixMap);

		expect(sharedVars.size).toBe(2);
		expect(prefixMap.size).toBe(2);
		// Both variable names should appear in the result.
		for (const varName of sharedVars.keys()) {
			expect(object.source).toContain(varName);
		}
	});

	test("shares the prefixMap with factorManifestValues", () => {
		const values = new Map<string, FactoredObject>();
		const sharedVars = new Map<string, string>();
		const prefixMap = new Map<string, string>();

		// First, factor a manifest value.
		const largeValue = JSON.stringify({ a: "x".repeat(50) });
		const manifest = `globalThis.__RSC_MANIFEST["/page"] = { "clientModules": ${largeValue} };`;
		factorManifestValues(manifest, values, prefixMap);
		expect(prefixMap.size).toBe(1);

		// Then, factor chunks using the same prefixMap.
		const chunksArray = JSON.stringify(["chunk-a-long-name.js", "chunk-b-long-name.js"]);
		const input = `{ "mod1": { "id": "1", "chunks": ${chunksArray} } }`;
		factorObjectValues(
			new Map([["object", { source: input, isEntryCssFiles: false }]]),
			sharedVars,
			prefixMap
		);

		// The prefixMap should now have 2 entries.
		expect(prefixMap.size).toBe(2);
		// The variable names should be different.
		const allVarNames = [...values.keys(), ...sharedVars.keys()];
		expect(new Set(allVarNames).size).toBe(2);
	});

	test("returns input unchanged when no chunks pairs are found", () => {
		const sharedVars = new Map<string, string>();
		const prefixMap = new Map<string, string>();
		const input = `{ "mod1": { "id": "1", "name": "test" } }`;

		const object = { source: input, isEntryCssFiles: false };
		factorObjectValues(new Map([["object", object]]), sharedVars, prefixMap);

		expect(object.source).toBe(input);
		expect(sharedVars.size).toBe(0);
	});

	test("lifts large inline CSS only in objects factored from entryCSSFiles", () => {
		const sharedVars = new Map<string, string>();
		const entry = { inlined: true, content: ".single-use-css { color: rebeccapurple; }" };
		const small = { inlined: true, content: ".a{}" };
		const linked = { ...entry, inlined: false };
		const source = JSON.stringify({ layout: [entry, small, linked] });
		const otherSource = JSON.stringify({ module: entry });
		const cssObject = { source, isEntryCssFiles: true };
		const otherObject = { source: otherSource, isEntryCssFiles: false };

		factorObjectValues(
			new Map([
				["css", cssObject],
				["other", otherObject],
			]),
			sharedVars,
			new Map()
		);

		expect(sharedVars.size).toBe(1);
		const [varName, literal] = [...sharedVars.entries()][0]!;
		expect(literal).toBe(JSON.stringify(entry.content));
		expect(cssObject.source).toBe(source.replace(literal, varName));
		expect(otherObject.source).toBe(otherSource);
	});
});
