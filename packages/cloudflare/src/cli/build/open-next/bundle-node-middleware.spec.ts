import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { build, type BuildOptions } from "esbuild";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
	getMiddlewareChunks,
	getNodeMiddlewareResolveOptions,
	nodeBuiltinsPlugin,
	opentelemetryFallbackPlugin,
} from "./bundle-node-middleware.js";

const execFileAsync = promisify(execFile);

// Spawning a Node.js process can exceed the default 5s timeout when the test files run in parallel.
const SPAWN_TIMEOUT_MS = 30_000;

/**
 * Bundles `contents` with `nodeBuiltinsPlugin` installed.
 *
 * Mirrors the esbuild options `bundleNodeMiddleware` uses, as the plugin behaviour depends on
 * them: with `platform: "node"` esbuild leaves the builtins external, the `require` calls the
 * plugin does not handle are emitted as calls to esbuild's `__require` helper, which throws in workerd.
 *
 * @param contents Source of the entry point, treated as CommonJS.
 * @param options Extra esbuild options.
 * @returns The bundled output.
 */
async function bundle(contents: string, options: BuildOptions = {}): Promise<string> {
	const result = await build({
		stdin: { contents, loader: "js", resolveDir: import.meta.dirname },
		bundle: true,
		format: "esm",
		platform: "node",
		target: "es2022",
		write: false,
		logLevel: "silent",
		plugins: [nodeBuiltinsPlugin()],
		...options,
	});
	return result.outputFiles![0]!.text;
}

/**
 * Extracts the section of the bundle holding the virtual module for `builtin`.
 *
 * @param code The bundled output.
 * @param builtin The prefixed builtin, i.e. `node:crypto`.
 * @returns The lines of the section.
 */
function getVirtualModule(code: string, builtin: string): string {
	const header = `// node-builtins:${builtin}`;
	const start = code.indexOf(header);
	expect(start, `${header} not found in:\n${code}`).toBeGreaterThanOrEqual(0);
	const next = code.indexOf("\n//", start + header.length);
	return code.slice(start, next === -1 ? undefined : next).trim();
}

/**
 * Runs `script` in a Node.js child process with the bundle importable as `BUNDLE_URL`.
 *
 * The bundle has to be evaluated out of process: Vitest resolves dynamic imports through Vite,
 * which transforms the module and applies its own `node:` interop instead of running the bundle
 * as plain ESM. That silently makes the assertions below hold whatever the plugin emits.
 *
 * @param code The bundled output.
 * @param script Body writing a JSON result to stdout, run as an ES module.
 * @returns The parsed JSON the script wrote.
 * @throws When the child process fails.
 */
async function runInNode(code: string, script: string): Promise<unknown> {
	const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
		env: {
			...process.env,
			BUNDLE_URL: `data:text/javascript,${encodeURIComponent(code)}`,
		},
	});
	return JSON.parse(stdout);
}

/**
 * Bundles and evaluates `contents`, returning what it assigns to `module.exports`.
 *
 * @param contents Source of the entry point, treated as CommonJS.
 * @returns The exported value, which has to be JSON serializable.
 */
async function bundleAndEvaluate(contents: string): Promise<unknown> {
	return runInNode(
		await bundle(contents),
		`const { default: value } = await import(process.env.BUNDLE_URL);
		process.stdout.write(JSON.stringify(value));`
	);
}

describe("nodeBuiltinsPlugin", { timeout: SPAWN_TIMEOUT_MS }, () => {
	test("converts `require` calls into a CommonJS virtual module", async () => {
		const code = await bundle(`module.exports = require("node:crypto");`);

		expect(getVirtualModule(code, "node:crypto")).toMatchInlineSnapshot(`
			"// node-builtins:node:crypto
			import * as mod from "node:crypto";
			var require_node_crypto = __commonJS({
			  "node-builtins:node:crypto"(exports, module) {
			    module.exports = mod.default ?? mod;
			  }
			});"
		`);

		// The virtual module must stay CommonJS: were it ESM, esbuild would wrap it with
		// `__toCommonJS` and `require` would see a copy of the named exports rather than the module.
		expect(code).not.toContain("__toCommonJS");
		expect(code).not.toContain("__esModule");
	});

	test("normalizes bare builtins to their `node:` prefixed form", async () => {
		const code = await bundle(`module.exports = require("crypto");`);

		expect(getVirtualModule(code, "node:crypto")).toContain(`import * as mod from "node:crypto";`);
		expect(code).not.toContain(`"crypto"`);
	});

	test("keeps imported builtins external", async () => {
		const code = await bundle(`import crypto from "crypto";\nexport default crypto.randomUUID;`);

		// Imports are provided by workerd, only `require` calls need the virtual module.
		expect(code).toContain(`import crypto from "node:crypto";`);
		expect(code).not.toContain("node-builtins");
	});

	test("ignores specifiers that are not builtins", async () => {
		const code = await bundle(`module.exports = require("not-a-builtin/crypto");`, {
			external: ["not-a-builtin/crypto"],
		});

		expect(code).not.toContain("node-builtins");
	});

	test("`require` returns the module itself", async () => {
		const code = await bundle(`module.exports = require("node:crypto");`);

		const result = await runInNode(
			code,
			`const { default: required } = await import(process.env.BUNDLE_URL);
			process.stdout.write(JSON.stringify({
				// The very module \`node:crypto\` provides, not a copy of its named exports:
				// a copy silently drops everything the named exports do not expose.
				isBuiltinModule: required === (await import("node:crypto")).default,
				// Node.js does not set \`__esModule\` on the result of \`require("node:crypto")\` either.
				hasEsModuleFlag: Object.hasOwn(required, "__esModule"),
			}));`
		);

		expect(result).toEqual({ isBuiltinModule: true, hasEsModuleFlag: false });
	});

	test("`require` interops with the middleware compiled by Next.js", async () => {
		// How the `import crypto from "node:crypto"` of a `proxy.ts` is compiled.
		const uuid = await bundleAndEvaluate(`
			function _interop_require_default(obj) {
				return obj && obj.__esModule ? obj : { default: obj };
			}
			const crypto = _interop_require_default(require("node:crypto"));
			module.exports = crypto.default.randomUUID();
		`);

		expect(uuid).toMatch(/^[0-9a-f-]{36}$/);
	});
});

describe("opentelemetryFallbackPlugin", { timeout: SPAWN_TIMEOUT_MS }, () => {
	// The module of Next.js requiring `@opentelemetry/api`.
	const tracer = "next/dist/server/lib/trace/tracer.js";
	// The entry points `@opentelemetry/api` declares.
	const packageJson = JSON.stringify({
		name: "@opentelemetry/api",
		main: "build/src/index.js",
		module: "build/esm/index.js",
		exports: { ".": { module: "./build/esm/index.js", default: "./build/src/index.js" } },
	});

	let dir: string;

	/**
	 * Writes files to the `node_modules` of the temporary directory.
	 *
	 * @param files File contents by path.
	 */
	function writeNodeModules(files: Record<string, string>): void {
		for (const [file, contents] of Object.entries(files)) {
			const filePath = path.join(dir, "node_modules", file);
			mkdirSync(path.dirname(filePath), { recursive: true });
			writeFileSync(filePath, contents);
		}
	}

	/**
	 * Bundles `tracer.js` and evaluates it.
	 *
	 * Mirrors the esbuild options `bundleNodeMiddleware` uses to resolve the packages.
	 *
	 * @returns The `source` exported by the module `@opentelemetry/api` was resolved to.
	 */
	async function getOpentelemetrySource(): Promise<unknown> {
		const result = await build({
			entryPoints: [path.join(dir, "node_modules", tracer)],
			bundle: true,
			format: "esm",
			platform: "node",
			target: "es2022",
			conditions: ["workerd"],
			write: false,
			logLevel: "silent",
			plugins: [opentelemetryFallbackPlugin()],
		});
		return runInNode(
			result.outputFiles![0]!.text,
			`const { default: value } = await import(process.env.BUNDLE_URL);
			process.stdout.write(JSON.stringify(value));`
		);
	}

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "bundle-node-middleware-test-"));
		writeNodeModules({
			[tracer]: `module.exports = require("@opentelemetry/api").source;`,
			"next/dist/compiled/@opentelemetry/api/index.js": `module.exports = { source: "next" };`,
		});
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test("uses the copy compiled into Next.js when the package is not installed", async () => {
		expect(await getOpentelemetrySource()).toBe("next");
	});

	// Next.js only traces the CommonJS build of the package (#1400)
	test("uses the traced CommonJS build of the package", async () => {
		writeNodeModules({
			"@opentelemetry/api/package.json": packageJson,
			"@opentelemetry/api/build/src/index.js": `module.exports = { source: "cjs" };`,
		});

		expect(await getOpentelemetrySource()).toBe("cjs");
	});

	test("does not use the `module` entry point of the package", async () => {
		writeNodeModules({
			"@opentelemetry/api/package.json": packageJson,
			"@opentelemetry/api/build/src/index.js": `module.exports = { source: "cjs" };`,
			"@opentelemetry/api/build/esm/index.js": `export const source = "esm";`,
		});

		expect(await getOpentelemetrySource()).toBe("cjs");
	});
});

describe("getMiddlewareChunks", () => {
	let dir: string;

	/**
	 * Writes empty files to the temporary directory.
	 *
	 * @param files The paths of the files, relative to the temporary directory.
	 */
	function writeFiles(files: string[]): void {
		for (const file of files) {
			const filePath = path.join(dir, file);
			mkdirSync(path.dirname(filePath), { recursive: true });
			writeFileSync(filePath, "");
		}
	}

	/**
	 * Writes the trace of the middleware to the app and returns the chunks for the output.
	 *
	 * @param files The files of the trace, relative to the `.next/server` directory of the app.
	 * @returns The chunks, relative to the `.next/server` directory of the output.
	 */
	function getChunks(files: string[]): string[] {
		const tracePath = path.join(dir, "app/.next/server/middleware.js.nft.json");
		mkdirSync(path.dirname(tracePath), { recursive: true });
		writeFileSync(tracePath, JSON.stringify({ version: 1, files }));
		const dotNextServerDir = path.join(dir, "output/.next/server");
		return getMiddlewareChunks(tracePath, dotNextServerDir).map((chunk) =>
			path.relative(dotNextServerDir, chunk).replaceAll(path.sep, "/")
		);
	}

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "bundle-node-middleware-test-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test("returns the traced chunks", () => {
		writeFiles([
			"output/.next/server/chunks/[turbopack]_runtime.js",
			"output/.next/server/chunks/nested/1.js",
			"output/.next/server/chunks/2.wasm",
		]);

		expect(getChunks(["chunks/[turbopack]_runtime.js", "chunks/nested/1.js", "chunks/2.wasm"])).toEqual([
			"chunks/[turbopack]_runtime.js",
			"chunks/nested/1.js",
			"chunks/2.wasm",
		]);
	});

	// `@opennextjs/aws` also copies the files traced for the instrumentation hook (#1401)
	test("does not return the chunks that are not in the trace", () => {
		writeFiles(["output/.next/server/chunks/1.js", "output/.next/server/chunks/instrumentation.js"]);

		expect(getChunks(["chunks/1.js"])).toEqual(["chunks/1.js"]);
	});

	test("only returns the `.js` and `.wasm` files of the chunks directory", () => {
		writeFiles([
			"output/.next/server/chunks/1.js",
			"output/.next/server/chunks/1.js.map",
			"output/.next/server/webpack-runtime.js",
			"output/.next/server/middleware-manifest.json",
			"output/node_modules/next/dist/server/web/adapter.js",
		]);

		expect(
			getChunks([
				"chunks/1.js",
				"chunks/1.js.map",
				"webpack-runtime.js",
				"middleware-manifest.json",
				"../../node_modules/next/dist/server/web/adapter.js",
			])
		).toEqual(["chunks/1.js"]);
	});

	test("does not return the traced chunks missing from the output", () => {
		writeFiles(["output/.next/server/chunks/1.js"]);

		expect(getChunks(["chunks/1.js", "chunks/2.js"])).toEqual(["chunks/1.js"]);
	});
});

describe("getNodeMiddlewareResolveOptions", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "node-middleware-externals-"));
		// A package whose `workerd` build imports `cloudflare:*` modules, as `postgres` 4 does.
		const files: Record<string, string> = {
			"node_modules/pg-like/package.json": JSON.stringify({
				name: "pg-like",
				exports: { ".": { workerd: "./cf.js", default: "./node.js" } },
			}),
			"node_modules/pg-like/cf.js": `import { connect } from "cloudflare:sockets"; export const sockets = () => import("cloudflare:workers"); export { connect };`,
			"node_modules/pg-like/node.js": `export const connect = () => "node";`,
		};
		for (const [file, contents] of Object.entries(files)) {
			mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
			writeFileSync(path.join(dir, file), contents);
		}
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * Bundles a module importing `pg-like` with the resolution options `bundleNodeMiddleware` uses.
	 *
	 * @param options The resolution options, see {@link getNodeMiddlewareResolveOptions}.
	 * @returns The bundled output.
	 */
	async function bundlePackage(options: BuildOptions): Promise<string> {
		const result = await build({
			stdin: { contents: `export * from "pg-like";`, resolveDir: dir },
			bundle: true,
			format: "esm",
			write: false,
			logLevel: "silent",
			...options,
		});
		return result.outputFiles![0]!.text;
	}

	// See https://github.com/opennextjs/opennextjs-cloudflare/issues/1487
	test("leaves the cloudflare: imports of a package's workerd build to wrangler", async () => {
		const bundled = await bundlePackage(getNodeMiddlewareResolveOptions(true));

		expect(bundled).toContain(`from "cloudflare:sockets"`);
		expect(bundled).toContain(`import("cloudflare:workers")`);
	});

	test("esbuild can not resolve the cloudflare: imports when they are not external", async () => {
		const options = { ...getNodeMiddlewareResolveOptions(true), external: [] };

		await expect(bundlePackage(options)).rejects.toThrow(/Could not resolve "cloudflare:sockets"/);
	});

	test("resolves the Node.js build of the packages without the workerd condition", async () => {
		const bundled = await bundlePackage(getNodeMiddlewareResolveOptions(false));

		expect(bundled).toContain(`"node"`);
		expect(bundled).not.toContain("cloudflare:");
	});
});
