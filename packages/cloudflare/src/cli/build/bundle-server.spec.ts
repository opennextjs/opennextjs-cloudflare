import path from "node:path";

import { build } from "esbuild";
import { describe, expect, test } from "vitest";

import { getShimAliases, patchRequireHelper, serverExternals, serverNameOptions } from "./bundle-server.js";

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

describe("serverNameOptions", () => {
	// A top-level `io` in an ES module (as in the minified Satori code of `@vercel/og`) and a
	// `function io` in a CommonJS module (as the app router component in the prebuilt Next.js runtime).
	const files: Record<string, string> = {
		"entry.js": `import { emoji } from "./satori.js"; import router from "./runtime.cjs"; export { emoji, router };`,
		"satori.js": `var io = { emoji: /x/ }; export const emoji = io.emoji;`,
		"runtime.cjs": `function io() { return "router"; } module.exports = io;`,
	};

	async function bundle(options: object) {
		const result = await build({
			entryPoints: ["entry.js"],
			bundle: true,
			write: false,
			format: "esm",
			platform: "node",
			logLevel: "silent",
			...options,
			plugins: [
				{
					name: "virtual-files",
					setup(b) {
						b.onResolve({ filter: /.*/ }, (args) => ({
							path: path.basename(args.path),
							namespace: "virtual",
						}));
						b.onLoad({ filter: /.*/, namespace: "virtual" }, (args) => ({
							contents: files[args.path],
							loader: "js",
						}));
					},
				},
			],
		});
		const code = result.outputFiles[0]!.text;
		const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
		return { code, router: mod.router as () => string };
	}

	test("esbuild renames the clashing function without keepNames", async () => {
		const { code, router } = await bundle({ minifyIdentifiers: false });

		expect(code).toContain("function io2(");
		expect(router.name).toBe("io2");
	});

	test("the renamed function keeps its name", async () => {
		const { code, router } = await bundle(serverNameOptions);

		expect(code).toContain("function io2(");
		expect(router.name).toBe("io");
		expect(router()).toBe("router");
	});
});
