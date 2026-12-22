import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import { ContentUpdater } from "@opennextjs/aws/plugins/content-updater.js";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { inlineLoadManifest } from "./load-manifest.js";
import { externalizePrerenderManifest } from "./prerender-manifest.js";

const require = createRequire(import.meta.url);
const manifest = { version: 4, routes: { "/product": { initialRevalidateSeconds: 60 } } };
const manifestText = JSON.stringify(manifest);
const manifestPath = "/app/.next/prerender-manifest.json";

type Loader = {
	loadManifest: (
		path: string,
		shouldCache?: boolean,
		cache?: Map<string, unknown>,
		skipParse?: boolean,
		handleMissing?: boolean
	) => unknown;
	clearManifestCache: (path: string, cache?: Map<string, unknown>) => boolean;
};

type ManifestPatcher = {
	patch: (contents: string) => Promise<string>;
	cleanup: () => void;
};

/**
 * Create a patcher applying the `inlineLoadManifest` plugin to a manifest loader.
 *
 * Creates a temporary build output containing a `prerender-manifest.json`.
 * Call `cleanup` to remove it.
 *
 * @param version The Next.js version.
 * @param prerenderManifestText The content of the `prerender-manifest.json`.
 * @param clientReferenceManifests Client reference manifests keyed by app route.
 * @returns The patcher.
 */
function createManifestPatcher(
	version: string,
	prerenderManifestText = manifestText,
	clientReferenceManifests: Record<string, unknown> = {}
): ManifestPatcher {
	const outputDir = mkdtempSync(join(tmpdir(), "opennext-manifest-"));
	const dotNextDir = join(outputDir, "server-functions/default/.next");
	mkdirSync(dotNextDir, { recursive: true });
	writeFileSync(join(dotNextDir, "prerender-manifest.json"), prerenderManifestText);
	for (const [route, value] of Object.entries(clientReferenceManifests)) {
		const manifestFile = join(dotNextDir, "server/app", `${route}_client-reference-manifest.js`);
		mkdirSync(dirname(manifestFile), { recursive: true });
		writeFileSync(
			manifestFile,
			`globalThis.__RSC_MANIFEST ??= {};
globalThis.__RSC_MANIFEST[${JSON.stringify(`/${route}`)}] = ${JSON.stringify(value)};`
		);
	}

	const buildOpts = {
		outputDir,
		appBuildOutputPath: "/app",
		monorepoRoot: "/app",
		nextVersion: version,
	} as BuildOptions;
	const updater = new ContentUpdater(buildOpts);
	inlineLoadManifest(updater, buildOpts);
	const loaderPath = join(outputDir, "node_modules/next/dist/server/load-manifest.external.js");
	mkdirSync(dirname(loaderPath), { recursive: true });
	return {
		patch: async (contents: string) => {
			writeFileSync(loaderPath, contents);
			const result = await build({
				entryPoints: [loaderPath],
				write: false,
				logLevel: "silent",
				plugins: [updater.plugin],
			});
			return result.outputFiles[0]!.text;
		},
		cleanup: () => rmSync(outputDir, { recursive: true, force: true }),
	};
}

describe.each(["15.5.28", "16.4.1"])("inlined loadManifest (Next %s)", (version) => {
	let patcher: ManifestPatcher;
	let patched: string;

	beforeAll(async () => {
		patcher = createManifestPatcher(version);
		const contents = readFileSync(
			new URL(`./fixtures/load-manifest/next-${version}.txt`, import.meta.url),
			"utf8"
		);
		patched = await patcher.patch(contents);
	});

	afterAll(() => patcher?.cleanup());

	function load(): Loader {
		return runInNewContext(`${patched}; ({ loadManifest, clearManifestCache })`, {
			_fs: {
				readFileSync: () => {
					throw new Error("The worker must not read a manifest from disk");
				},
			},
			_deepfreeze: require("next/dist/shared/lib/deep-freeze.js"),
			process: { env: { NEXT_BUILD_ID: "test-build-id" } },
		});
	}

	test("reuses and deeply freezes a cached manifest across repeated loads", () => {
		const { loadManifest } = load();
		const first = loadManifest(manifestPath);
		expect(first).toEqual(manifest);
		expect(Object.isFrozen(first)).toBe(true);
		expect(Object.isFrozen(Reflect.get(first as object, "routes"))).toBe(true);
		for (let i = 0; i < 20; i++) expect(loadManifest(manifestPath)).toBe(first);
	});

	test("uncached loads are fresh and mutable without changing the cached value", () => {
		const { loadManifest } = load();
		const cached = loadManifest(manifestPath);
		const uncached = loadManifest(manifestPath, false);
		expect(uncached).toEqual(cached);
		expect(uncached).not.toBe(cached);
		expect(loadManifest(manifestPath, false)).not.toBe(uncached);
		expect(Object.isFrozen(uncached)).toBe(false);
		Reflect.set(uncached as object, "version", 99);
		expect(loadManifest(manifestPath)).toEqual(manifest);
	});

	test("honors a caller's cache and clearManifestCache", () => {
		const { loadManifest, clearManifestCache } = load();
		const cache = new Map<string, unknown>();
		const first = loadManifest(manifestPath, true, cache);
		expect(cache.get(manifestPath)).toBe(first);
		expect(loadManifest(manifestPath, true, cache)).toBe(first);
		expect(loadManifest(manifestPath)).not.toBe(first);
		expect(clearManifestCache(manifestPath, cache)).toBe(true);
		expect(loadManifest(manifestPath, true, cache)).not.toBe(first);
		const shared = loadManifest(manifestPath);
		expect(clearManifestCache(manifestPath)).toBe(true);
		expect(loadManifest(manifestPath)).not.toBe(shared);
	});

	test("keeps raw reads and BUILD_ID working", () => {
		const { loadManifest } = load();
		expect(loadManifest(manifestPath, false, undefined, true)).toBe(manifestText);
		expect(loadManifest("/app/.next/BUILD_ID", true, undefined, true)).toBe("test-build-id");
	});

	test("keeps optional manifest fallbacks and rejects unknown required manifests", () => {
		const { loadManifest } = load();
		expect(loadManifest("/app/.next/prefetch-hints.json")).toEqual({});
		expect(() => loadManifest("/app/.next/unknown.json")).toThrow("Unexpected loadManifest");
	});

	test("has no filesystem reads left in the generated loader", () => {
		expect(patched).not.toContain("readFileSync");
	});
});

describe("invalid manifest", () => {
	let patcher: ManifestPatcher;

	beforeAll(() => {
		patcher = createManifestPatcher("16.4.1", "{ not json");
	});

	afterAll(() => patcher?.cleanup());

	test("fails the build", async () => {
		const contents = readFileSync(
			new URL("./fixtures/load-manifest/next-16.4.1.txt", import.meta.url),
			"utf8"
		);
		await expect(patcher.patch(contents)).rejects.toThrow("Failed to parse the manifest");
	});
});

test("shares repeated CSS and chunk arrays while preserving the evaluated client reference manifests", async () => {
	const sharedCss = '.opennext-shared-css::before { content: "入口"; }\n';
	const uniqueCss = ".opennext-unique-css { border: 2px solid purple; }".repeat(800);
	const linkedCss = { path: "static/chunks/linked.css", inlined: false };
	const chunks = ["static/chunks/opennext-shared-client-chunk.js"];
	const alpha = {
		clientModules: { alpha: { id: 1, chunks } },
		entryCSSFiles: {
			layout: [
				{ path: "static/chunks/shared.css", inlined: true, content: sharedCss },
				linkedCss,
				{ path: "static/chunks/unique.css", inlined: true, content: uniqueCss },
			],
		},
	};
	const beta = {
		clientModules: { beta: { id: 2, chunks } },
		entryCSSFiles: {
			"beta/page": [linkedCss, { path: "static/chunks/also-shared.css", inlined: true, content: sharedCss }],
			layout: [{ path: "static/chunks/shared.css", inlined: true, content: sharedCss }],
		},
	};
	const originals = { "alpha/page": alpha, "beta/page": beta, "gamma/page": alpha };
	const patcher = createManifestPatcher("16.4.1", manifestText, originals);
	try {
		const contents = readFileSync(
			new URL("./fixtures/load-manifest/next-16.4.1.txt", import.meta.url),
			"utf8"
		);
		const patched = await patcher.patch(
			contents + '\nfunction evalManifest(path, cache) { throw new Error("Unpatched evalManifest"); }\n'
		);
		const evaluate = runInNewContext(`${patched}; evalManifest;`);
		for (const [route, value] of Object.entries(originals)) {
			const result = evaluate(`/app/.next/server/app/${route}_client-reference-manifest.js`);
			const expected = {
				__RSC_MANIFEST: { [`/${route}`]: value },
			};
			expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
		}
		expect(patched.split(".opennext-shared-css")).toHaveLength(2);
		expect(patched).toMatch(/const v[0-9a-f]+\s*=\s*"\.opennext-unique-css/);
		expect(patched.split("opennext-shared-client-chunk.js")).toHaveLength(2);
	} finally {
		patcher.cleanup();
	}
});

describe.each(["15.5.28", "16.4.1"])("shared PrerenderManifest in loadManifest (Next %s)", (version) => {
	const sharedImport = "./cloudflare/prerender-manifest.mjs";
	let outputDir: string;
	let bundled: string;
	let loadCounter = 0;

	beforeAll(async () => {
		outputDir = mkdtempSync(join(tmpdir(), "opennext-shared-manifest-"));
		const dotNextDir = join(outputDir, "server-functions/default/.next");
		mkdirSync(dotNextDir, { recursive: true });
		writeFileSync(join(dotNextDir, "prerender-manifest.json"), manifestText);

		const buildOpts = {
			outputDir,
			appBuildOutputPath: "/app",
			monorepoRoot: "/app",
			nextVersion: version,
		} as BuildOptions;
		const updater = new ContentUpdater(buildOpts);
		inlineLoadManifest(updater, buildOpts, sharedImport);

		const loaderPath = join(outputDir, "node_modules/next/dist/server/load-manifest.external.js");
		mkdirSync(dirname(loaderPath), { recursive: true });
		const fixture = readFileSync(
			new URL(`./fixtures/load-manifest/next-${version}.txt`, import.meta.url),
			"utf8"
		);
		const deepFreezePath = require.resolve("next/dist/shared/lib/deep-freeze.js");
		writeFileSync(
			loaderPath,
			`const _deepfreeze = require(${JSON.stringify(deepFreezePath)});\n${fixture}\nmodule.exports = { loadManifest, clearManifestCache };\n`
		);

		const entryPath = join(outputDir, "entry.mjs");
		writeFileSync(
			entryPath,
			`export { PrerenderManifest as sharedPrerenderManifest } from ${JSON.stringify(sharedImport)};
export { loadManifest, clearManifestCache } from "./node_modules/next/dist/server/load-manifest.external.js";
`
		);

		const result = await build({
			entryPoints: [entryPath],
			bundle: true,
			format: "esm",
			platform: "node",
			write: false,
			logLevel: "silent",
			plugins: [externalizePrerenderManifest(sharedImport), updater.plugin],
		});
		bundled = result.outputFiles[0]!.text;
	});

	afterAll(() => rmSync(outputDir, { recursive: true, force: true }));

	async function loadWithShared(): Promise<{ loader: Loader; shared: Record<string, unknown> }> {
		const runDir = join(outputDir, `run-${++loadCounter}`);
		mkdirSync(join(runDir, "cloudflare"), { recursive: true });
		const sharedPath = join(runDir, "cloudflare/prerender-manifest.mjs");
		writeFileSync(sharedPath, `export const PrerenderManifest = ${manifestText};\n`);
		const bundlePath = join(runDir, "bundle.mjs");
		writeFileSync(bundlePath, bundled);

		const prevBuildId = process.env.NEXT_BUILD_ID;
		process.env.NEXT_BUILD_ID = "test-build-id";
		try {
			const loaderMod = (await import(pathToFileURL(bundlePath).href)) as Loader & {
				sharedPrerenderManifest: Record<string, unknown>;
			};
			return { loader: loaderMod, shared: loaderMod.sharedPrerenderManifest };
		} finally {
			if (prevBuildId === undefined) {
				delete process.env.NEXT_BUILD_ID;
			} else {
				process.env.NEXT_BUILD_ID = prevBuildId;
			}
		}
	}

	test("imports the shared manifest externally instead of inlining prerender-manifest.json", () => {
		expect(bundled).toContain(`from "${sharedImport}"`);
		expect(bundled).not.toContain("initialRevalidateSeconds");
		expect(bundled).not.toContain("readFileSync");
	});

	test("shares the exact frozen PrerenderManifest instance on cached loads", async () => {
		const {
			loader: { loadManifest },
			shared,
		} = await loadWithShared();

		const first = loadManifest(manifestPath);
		expect(first).toBe(shared);
		expect(Object.isFrozen(first)).toBe(true);
		expect(Object.isFrozen(Reflect.get(first as object, "routes"))).toBe(true);
		expect(loadManifest("/other/.next/prerender-manifest.json")).toBe(shared);
	});

	test("returns a fresh mutable clone on uncached loads without mutating the shared manifest", async () => {
		const {
			loader: { loadManifest },
			shared,
		} = await loadWithShared();

		const cached = loadManifest(manifestPath);
		const uncached = loadManifest(manifestPath, false);
		expect(uncached).toEqual(manifest);
		expect(uncached).not.toBe(cached);
		expect(Object.isFrozen(uncached)).toBe(false);
		Reflect.set(uncached as object, "version", 99);
		expect(shared.version).toBe(4);
		expect(loadManifest(manifestPath)).toEqual(manifest);
	});

	test("serializes the shared manifest on skipParse raw reads", async () => {
		const {
			loader: { loadManifest },
		} = await loadWithShared();

		expect(loadManifest(manifestPath, false, undefined, true)).toBe(manifestText);
		const prevBuildId = process.env.NEXT_BUILD_ID;
		process.env.NEXT_BUILD_ID = "test-build-id";
		try {
			expect(loadManifest("/app/.next/BUILD_ID", true, undefined, true)).toBe("test-build-id");
		} finally {
			if (prevBuildId === undefined) {
				delete process.env.NEXT_BUILD_ID;
			} else {
				process.env.NEXT_BUILD_ID = prevBuildId;
			}
		}
	});
});

test("extracts renamed loadManifest parameter names without hard-coding shouldCache or skipParse", async () => {
	const sharedImport = "./cloudflare/prerender-manifest.mjs";
	const dir = mkdtempSync(join(tmpdir(), "opennext-renamed-params-"));
	try {
		const dotNextDir = join(dir, "server-functions/default/.next");
		mkdirSync(dotNextDir, { recursive: true });
		writeFileSync(join(dotNextDir, "prerender-manifest.json"), manifestText);

		const buildOpts = {
			outputDir: dir,
			appBuildOutputPath: "/app",
			monorepoRoot: "/app",
			nextVersion: "16.5.2",
		} as BuildOptions;
		const updater = new ContentUpdater(buildOpts);
		inlineLoadManifest(updater, buildOpts, sharedImport);

		const deepFreezePath = require.resolve("next/dist/shared/lib/deep-freeze.js");
		const loaderPath = join(dir, "node_modules/next/dist/server/load-manifest.external.js");
		mkdirSync(dirname(loaderPath), { recursive: true });
		writeFileSync(
			loaderPath,
			`const _deepfreeze = require(${JSON.stringify(deepFreezePath)});
const sharedCache = new Map();
function loadManifest(p, c = true, m = sharedCache, raw = false) {
	if (c && m.has(p)) return m.get(p);
	let data = (0, _fs.readFileSync)(p, "utf8");
	if (!raw) {
		data = JSON.parse(data);
		if (c) data = (0, _deepfreeze.deepFreeze)(data);
	}
	if (c) m.set(p, data);
	return data;
}
module.exports = { loadManifest };
`
		);

		const entryPath = join(dir, "entry.mjs");
		writeFileSync(
			entryPath,
			`export { PrerenderManifest as sharedPrerenderManifest } from ${JSON.stringify(sharedImport)};
export { loadManifest } from "./node_modules/next/dist/server/load-manifest.external.js";
`
		);
		mkdirSync(join(dir, "cloudflare"), { recursive: true });
		const sharedPath = join(dir, "cloudflare/prerender-manifest.mjs");
		writeFileSync(sharedPath, `export const PrerenderManifest = ${manifestText};\n`);

		const result = await build({
			entryPoints: [entryPath],
			bundle: true,
			format: "esm",
			platform: "node",
			write: false,
			logLevel: "silent",
			plugins: [externalizePrerenderManifest(sharedImport), updater.plugin],
		});
		const bundlePath = join(dir, "bundle.mjs");
		writeFileSync(bundlePath, result.outputFiles[0]!.text);

		const loaderMod = (await import(pathToFileURL(bundlePath).href)) as {
			loadManifest: Loader["loadManifest"];
			sharedPrerenderManifest: Record<string, unknown>;
		};

		expect(loaderMod.loadManifest(manifestPath)).toBe(loaderMod.sharedPrerenderManifest);
		expect(loaderMod.loadManifest(manifestPath, false)).toEqual(manifest);
		expect(loaderMod.loadManifest(manifestPath, false)).not.toBe(loaderMod.sharedPrerenderManifest);
		expect(loaderMod.loadManifest(manifestPath, false, undefined, true)).toBe(manifestText);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("falls back to string inlining for legacy three-parameter loadManifest without skipParse", async () => {
	const sharedImport = "./cloudflare/prerender-manifest.mjs";
	const dir = mkdtempSync(join(tmpdir(), "opennext-legacy-loader-"));
	try {
		const dotNextDir = join(dir, "server-functions/default/.next");
		mkdirSync(dotNextDir, { recursive: true });
		writeFileSync(join(dotNextDir, "prerender-manifest.json"), manifestText);

		const buildOpts = {
			outputDir: dir,
			appBuildOutputPath: "/app",
			monorepoRoot: "/app",
			nextVersion: "15.3.9",
		} as BuildOptions;
		const updater = new ContentUpdater(buildOpts);
		inlineLoadManifest(updater, buildOpts, sharedImport);

		const deepFreezePath = require.resolve("next/dist/shared/lib/deep-freeze.js");
		const loaderPath = join(dir, "node_modules/next/dist/server/load-manifest.js");
		mkdirSync(dirname(loaderPath), { recursive: true });
		writeFileSync(
			loaderPath,
			`const _deepfreeze = require(${JSON.stringify(deepFreezePath)});
const sharedCache = new Map();
function loadManifest(path, shouldCache = true, cache = sharedCache) {
	const cached = shouldCache && cache.get(path);
	if (cached) return cached;
	let manifest = JSON.parse((0, _fs.readFileSync)(path, "utf8"));
	if (shouldCache) {
		manifest = (0, _deepfreeze.deepFreeze)(manifest);
		cache.set(path, manifest);
	}
	return manifest;
}
module.exports = { loadManifest };
`
		);

		const entryPath = join(dir, "entry.mjs");
		writeFileSync(
			entryPath,
			`export { loadManifest } from "./node_modules/next/dist/server/load-manifest.js";\n`
		);

		const result = await build({
			entryPoints: [entryPath],
			bundle: true,
			format: "esm",
			platform: "node",
			write: false,
			logLevel: "silent",
			plugins: [externalizePrerenderManifest(sharedImport), updater.plugin],
		});
		const bundled = result.outputFiles[0]!.text;
		expect(bundled).not.toContain("__openNextPrerenderManifest");
		expect(bundled).not.toContain(`from "${sharedImport}"`);
		expect(bundled).not.toContain("readFileSync");

		const bundlePath = join(dir, "bundle.mjs");
		writeFileSync(bundlePath, bundled);
		const loaderMod = (await import(pathToFileURL(bundlePath).href)) as {
			loadManifest: (path: string, shouldCache?: boolean, cache?: Map<string, unknown>) => unknown;
		};

		const cached = loaderMod.loadManifest(manifestPath);
		expect(cached).toEqual(manifest);
		expect(Object.isFrozen(cached)).toBe(true);
		expect(loaderMod.loadManifest(manifestPath)).toBe(cached);

		const uncached = loaderMod.loadManifest(manifestPath, false);
		expect(uncached).toEqual(manifest);
		expect(uncached).not.toBe(cached);
		expect(Object.isFrozen(uncached)).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
