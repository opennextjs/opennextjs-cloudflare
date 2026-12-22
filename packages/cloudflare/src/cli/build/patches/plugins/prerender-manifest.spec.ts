import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { openNextEdgePlugins } from "@opennextjs/aws/plugins/edge.js";
import { build, type Plugin } from "esbuild";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	externalizePrerenderManifest,
	replacePrerenderManifestExport,
	sharePrerenderManifestPlugin,
} from "./prerender-manifest.js";

const require = createRequire(import.meta.url);
const awsConfigIndexPath = require.resolve("@opennextjs/aws/adapters/config/index.js");

function createMinimalDotNextDir(): { rootDir: string; nextDir: string; cleanup: () => void } {
	const rootDir = mkdtempSync(path.join(tmpdir(), "opennext-prerender-plugin-"));
	const nextDir = path.join(rootDir, ".next");
	mkdirSync(path.join(nextDir, "server"), { recursive: true });

	writeFileSync(path.join(nextDir, "BUILD_ID"), "test-build-id");
	writeFileSync(
		path.join(nextDir, "required-server-files.json"),
		JSON.stringify({ config: { basePath: "", trailingSlash: false } })
	);
	writeFileSync(
		path.join(nextDir, "routes-manifest.json"),
		JSON.stringify({
			basePath: "",
			caseSensitive: false,
			rewrites: [],
			redirects: [],
			headers: [],
			staticRoutes: [],
			dynamicRoutes: [],
		})
	);
	writeFileSync(
		path.join(nextDir, "prerender-manifest.json"),
		JSON.stringify({
			version: 4,
			routes: { "/sentinel-prerender-route": { initialRevalidateSeconds: 60 } },
			dynamicRoutes: {},
			preview: { previewModeId: "sentinel-preview-id" },
		})
	);
	writeFileSync(
		path.join(nextDir, "server/pages-manifest.json"),
		JSON.stringify({ "/404": "pages/404.html" })
	);
	writeFileSync(path.join(nextDir, "server/app-paths-manifest.json"), JSON.stringify({}));
	writeFileSync(path.join(nextDir, "app-path-routes-manifest.json"), JSON.stringify({}));
	writeFileSync(
		path.join(nextDir, "server/middleware-manifest.json"),
		JSON.stringify({ version: 3, middleware: {}, functions: {}, sortedMiddleware: [] })
	);
	writeFileSync(
		path.join(nextDir, "server/functions-config-manifest.json"),
		JSON.stringify({ version: 1, functions: {} })
	);

	return {
		rootDir,
		nextDir,
		cleanup: () => rmSync(rootDir, { recursive: true, force: true }),
	};
}

describe("sharePrerenderManifestPlugin", () => {
	let fixture: ReturnType<typeof createMinimalDotNextDir>;

	beforeAll(() => {
		fixture = createMinimalDotNextDir();
	});

	afterAll(() => fixture?.cleanup());

	async function bundleEntry(entryCode: string, plugins: Plugin[]): Promise<string> {
		const result = await build({
			stdin: {
				contents: entryCode,
				resolveDir: path.dirname(path.dirname(awsConfigIndexPath)),
			},
			bundle: true,
			write: false,
			format: "esm",
			platform: "node",
			logLevel: "silent",
			plugins,
		});
		return result.outputFiles[0]!.text;
	}

	test.each([
		{ order: "before openNextEdgePlugins", after: false },
		{ order: "after openNextEdgePlugins", after: true },
	])("imports PrerenderManifest externally instead of inlining it ($order)", async ({ after }) => {
		const manifestImport = "../cloudflare/prerender-manifest.mjs";
		const edgePlugin = openNextEdgePlugins({ nextDir: fixture.nextDir, isInCloudflare: true });
		const sharePlugin = sharePrerenderManifestPlugin({
			nextDir: fixture.nextDir,
			prerenderManifestImport: manifestImport,
		});
		const plugins = after ? [edgePlugin, sharePlugin] : [sharePlugin, edgePlugin];

		const bundled = await bundleEntry(
			`
import * as config from "./config/index.js";
export { config };
`,
			plugins
		);

		expect(bundled).toContain(`from "${manifestImport}"`);
		expect(bundled).not.toContain("sentinel-prerender-route");
		expect(bundled).not.toContain("sentinel-preview-id");
		expect(bundled).toContain("process.env.NEXT_PREVIEW_MODE_ID = PrerenderManifest?.preview?.previewModeId");
	});

	test("intercepts extensionless imports such as ../adapters/config", async () => {
		const manifestImport = "../../cloudflare/prerender-manifest.mjs";
		const openNextDistDir = path.dirname(path.dirname(path.dirname(awsConfigIndexPath)));
		const result = await build({
			stdin: {
				contents: `export { NextConfig, PrerenderManifest } from "../adapters/config";`,
				resolveDir: path.join(openNextDistDir, "core"),
			},
			bundle: true,
			write: false,
			format: "esm",
			platform: "node",
			logLevel: "silent",
			plugins: [
				openNextEdgePlugins({ nextDir: fixture.nextDir, isInCloudflare: true }),
				sharePrerenderManifestPlugin({
					nextDir: fixture.nextDir,
					prerenderManifestImport: manifestImport,
				}),
			],
		});
		const bundled = result.outputFiles[0]!.text;

		expect(bundled).toContain(`from "${manifestImport}"`);
		expect(bundled).not.toContain("sentinel-prerender-route");
	});

	test("exports the exact same symbols as @opennextjs/aws adapters/config/index.js", async () => {
		const upstreamSource = readFileSync(awsConfigIndexPath, "utf-8");
		const upstreamExports = [...upstreamSource.matchAll(/^export const (\w+)\s*=/gm)]
			.map((match) => match[1]!)
			.sort();

		const manifestImport = "../cloudflare/prerender-manifest.mjs";
		const bundled = await bundleEntry(`export * from "./config/index.js";`, [
			sharePrerenderManifestPlugin({
				nextDir: fixture.nextDir,
				prerenderManifestImport: manifestImport,
			}),
			openNextEdgePlugins({ nextDir: fixture.nextDir, isInCloudflare: true }),
		]);

		for (const symbol of upstreamExports) {
			expect(bundled).toContain(symbol);
		}
		expect(upstreamExports).toContain("PrerenderManifest");
	});

	test("throws when replacePrerenderManifestExport does not match exactly once", () => {
		expect(() => replacePrerenderManifestExport("export const NextConfig = {};", "../m.mjs")).toThrow(
			"Expected exactly 1 PrerenderManifest export"
		);
		expect(() =>
			replacePrerenderManifestExport(
				"export const PrerenderManifest = {};\nexport const PrerenderManifest = {};",
				"../m.mjs"
			)
		).toThrow("Expected exactly 1 PrerenderManifest export");
	});
});

describe("externalizePrerenderManifest", () => {
	test("keeps the relative specifier external even when imported from nested directories", async () => {
		const manifestImport = "../../../../cloudflare/prerender-manifest.mjs";
		const dir = mkdtempSync(path.join(tmpdir(), "opennext-ext-manifest-"));
		try {
			const nestedFile = path.join(dir, "node_modules/next/dist/server/load-manifest.external.js");
			const entryFile = path.join(dir, "index.mjs");
			mkdirSync(path.dirname(nestedFile), { recursive: true });
			writeFileSync(
				nestedFile,
				`import { PrerenderManifest as m } from "${manifestImport}";\nexport function getM() { return m; }\n`
			);
			writeFileSync(
				entryFile,
				`import { PrerenderManifest } from "${manifestImport}";\nimport { getM } from "./node_modules/next/dist/server/load-manifest.external.js";\nexport { PrerenderManifest, getM };\n`
			);

			const result = await build({
				entryPoints: [entryFile],
				bundle: true,
				write: false,
				format: "esm",
				platform: "node",
				logLevel: "silent",
				plugins: [externalizePrerenderManifest(manifestImport)],
			});
			const bundled = result.outputFiles[0]!.text;
			expect(bundled).toContain(`import { PrerenderManifest as m } from "${manifestImport}"`);
			expect(bundled).toContain(`import { PrerenderManifest } from "${manifestImport}"`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
