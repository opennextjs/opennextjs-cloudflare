import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import { build } from "esbuild";
import mockFs from "mock-fs";
import { afterEach, describe, expect, test } from "vitest";

import {
	getDefaultFunctionTraceFiles,
	getShimAliases,
	patchRequireHelper,
	serverExternals,
} from "./bundle-server.js";
import { patchVercelOgLibrary } from "./patches/ast/patch-vercel-og-library.js";

describe("getShimAliases", () => {
	const og = "next/dist/compiled/@vercel/og/index.edge.js";

	test("aliases `@vercel/og` to the throwing shim when it is not used", () => {
		expect(getShimAliases("/shims", false)[og]).toBe(path.join("/shims", "throw.js"));
	});

	test("does not alias `@vercel/og` when it is used", () => {
		expect(getShimAliases("/shims", true)).not.toHaveProperty([og]);
	});
});

describe("serverExternals", () => {
	const contents = `import { connect } from "cloudflare:sockets"; export const sockets = () => import("cloudflare:workers"); export { connect };`;

	function bundle(external: string[]) {
		return build({
			stdin: { contents, resolveDir: process.cwd() },
			bundle: true,
			write: false,
			format: "esm",
			platform: "node",
			external,
			logLevel: "silent",
		});
	}

	// i.e. the workerd build of postgres@4 (#1485)
	test("leaves the cloudflare: imports to wrangler", async () => {
		const bundled = (await bundle(serverExternals)).outputFiles[0]!.text;

		expect(bundled).toContain(`from "cloudflare:sockets"`);
		expect(bundled).toContain(`import("cloudflare:workers")`);
	});

	test("esbuild can not resolve the cloudflare: imports", async () => {
		await expect(bundle([])).rejects.toThrow(/Could not resolve "cloudflare:sockets"/);
	});
});

describe("patchRequireHelper", () => {
	test("renames esbuild's helper in a real bundle", async () => {
		const result = await build({
			stdin: { contents: `export const mod = require(process.env.MOD);`, resolveDir: process.cwd() },
			bundle: true,
			write: false,
			format: "esm",
			platform: "node",
			logLevel: "silent",
		});
		const bundled = result.outputFiles[0]!.text;

		expect(bundled).toContain("__require(");
		expect(patchRequireHelper(bundled)).not.toContain("__require(");
	});

	test("renames the helper and its numbered variants", () => {
		expect(patchRequireHelper(`var mod = __require("node:fs");`)).toBe(`var mod = require("node:fs");`);
		expect(patchRequireHelper(`var mod = __require2("node:fs");`)).toBe(`var mod = require("node:fs");`);
		expect(patchRequireHelper(`var p = __require.resolve("./cache.cjs");`)).toBe(
			`var p = require.resolve("./cache.cjs");`
		);
	});

	// `@rollup/plugin-commonjs` emits `exports.__require` lazy-init wrappers. Those
	// declarations are never matched, so renaming their call sites left the halves
	// disagreeing and threw `(...).require is not a function` on import.
	test("leaves `__require` properties alone", () => {
		expect(patchRequireHelper(`var t = mod.__require();`)).toBe(`var t = mod.__require();`);
		expect(patchRequireHelper(`var t = mod?.__require();`)).toBe(`var t = mod?.__require();`);
		expect(patchRequireHelper(`exports.__require = function () {};`)).toBe(
			`exports.__require = function () {};`
		);
	});

	test("leaves names that merely end in `__require` alone", () => {
		expect(patchRequireHelper(`var mod = my__require("node:fs");`)).toBe(`var mod = my__require("node:fs");`);
	});
});

describe("getDefaultFunctionTraceFiles", () => {
	const ogDir = "node_modules/next/dist/compiled/@vercel/og";
	const serverDir = "app/.next/server";
	const defaultDir = ".open-next/server-functions/default";
	const nodeImport = `e.exports=import("next/dist/compiled/@vercel/og/index.node.js")`;
	const edgeImport = `e.exports=import("next/dist/compiled/@vercel/og/index.edge.js")`;

	function makeBuildOpts(config: Partial<BuildOptions["config"]>): BuildOptions {
		return {
			appBuildOutputPath: "app",
			appPath: "app",
			monorepoRoot: "",
			outputDir: ".open-next",
			config: { default: {}, ...config },
		} as BuildOptions;
	}

	/** Mocks the Next build output with OG traces for `routes` and the default function output for `defaultRoutes`. */
	function mockBuild(routes: string[], defaultRoutes: string[]) {
		const traces = Object.fromEntries(
			routes.map((route) => {
				const trace = path.join(serverDir, `${route}.js.nft.json`);
				const og = path.relative(path.dirname(trace), path.join(ogDir, "index.node.js"));
				return [trace, JSON.stringify({ files: [og] })];
			})
		);
		const defaultEntries = Object.fromEntries(
			defaultRoutes.map((route) => [path.join(defaultDir, serverDir, `${route}.js`), nodeImport])
		);
		mockFs({
			[ogDir]: { "index.edge.js": `export {};`, "index.node.js": "" },
			[path.join(defaultDir, "app", ogDir)]: { "index.node.js": "" },
			...traces,
			...defaultEntries,
		});
	}

	afterEach(() => mockFs.restore());

	test("excludes the traces of routes split into another function", () => {
		mockBuild(["app/page", "app/blog/[slug]/page", "app/s/page", "pages/admin"], []);
		const buildOpts = makeBuildOpts({
			functions: {
				split: { routes: ["app/blog/[slug]/page", "pages/admin"], patterns: ["/blog/*", "/admin"] },
			},
		});

		expect(getDefaultFunctionTraceFiles(buildOpts).sort()).toEqual(
			[path.join(serverDir, "app/page.js.nft.json"), path.join(serverDir, "app/s/page.js.nft.json")].sort()
		);
	});

	test("excludes the middleware trace only when the middleware is external", () => {
		mockFs({ [path.join(serverDir, "middleware.js.nft.json")]: "{}" });

		expect(getDefaultFunctionTraceFiles(makeBuildOpts({}))).toEqual([
			path.join(serverDir, "middleware.js.nft.json"),
		]);
		expect(
			getDefaultFunctionTraceFiles(
				makeBuildOpts({ middleware: { external: true } } as BuildOptions["config"])
			)
		).toEqual([]);
	});

	// #1314: the route is not copied to the default function, patching it used to throw ENOENT.
	test("does not patch the default function for an OG route split into another function", () => {
		mockBuild(["app/og/page"], []);
		const buildOpts = makeBuildOpts({
			functions: { og: { routes: ["app/og/page"], patterns: ["/og"] } },
		});

		expect(
			patchVercelOgLibrary(buildOpts, {
				outputDir: defaultDir,
				traceFiles: getDefaultFunctionTraceFiles(buildOpts),
			})
		).toBe(false);
		expect(existsSync(path.join(defaultDir, "app", ogDir, "index.edge.js"))).toBe(false);
	});

	test("patches the default OG routes when other OG routes are split", () => {
		mockBuild(["app/og/page", "app/split-og/page"], ["app/og/page"]);
		const buildOpts = makeBuildOpts({
			functions: { split: { routes: ["app/split-og/page"], patterns: ["/split-og"] } },
		});

		expect(
			patchVercelOgLibrary(buildOpts, {
				outputDir: defaultDir,
				traceFiles: getDefaultFunctionTraceFiles(buildOpts),
			})
		).toBe(true);
		expect(readFileSync(path.join(defaultDir, serverDir, "app/og/page.js"), "utf-8")).toBe(edgeImport);
		expect(existsSync(path.join(defaultDir, "app", ogDir, "index.edge.js"))).toBe(true);
	});
});
