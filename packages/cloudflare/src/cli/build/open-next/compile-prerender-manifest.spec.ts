import { readFileSync } from "node:fs";
import path from "node:path";

import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import mockFs from "mock-fs";
import { afterEach, describe, expect, test } from "vitest";

import {
	compilePrerenderManifest,
	getPrerenderManifestImportPath,
	getPrerenderManifestModulePath,
} from "./compile-prerender-manifest.js";

describe("getPrerenderManifestImportPath", () => {
	test("computes relative POSIX paths for middleware and root or monorepo server bundles", () => {
		const outputDir = path.join("/repo", "apps", "web", ".open-next");

		expect(getPrerenderManifestImportPath(path.join(outputDir, "middleware", "handler.mjs"), outputDir)).toBe(
			"../cloudflare/prerender-manifest.mjs"
		);

		expect(
			getPrerenderManifestImportPath(
				path.join(outputDir, "server-functions", "default", "handler.mjs"),
				outputDir
			)
		).toBe("../../cloudflare/prerender-manifest.mjs");

		expect(
			getPrerenderManifestImportPath(
				path.join(outputDir, "server-functions", "default", "apps", "web", "handler.mjs"),
				outputDir
			)
		).toBe("../../../../cloudflare/prerender-manifest.mjs");

		expect(getPrerenderManifestImportPath(path.join(outputDir, "worker.js"), outputDir)).toBe(
			"./cloudflare/prerender-manifest.mjs"
		);
	});
});

describe("compilePrerenderManifest", () => {
	const options = {
		appBuildOutputPath: "/app",
		outputDir: "/app/.open-next",
	} as BuildOptions;

	afterEach(() => mockFs.restore());

	test("writes the minified prerender manifest as an ESM export", () => {
		const manifest = {
			version: 4,
			routes: { "/product": { initialRevalidateSeconds: 60 } },
			preview: { previewModeId: "abc123" },
		};
		mockFs({
			"/app/.next/prerender-manifest.json": JSON.stringify(manifest, null, 2),
		});

		compilePrerenderManifest(options);

		const outPath = getPrerenderManifestModulePath(options.outputDir);
		expect(readFileSync(outPath, "utf-8")).toBe(
			`export const PrerenderManifest = ${JSON.stringify(manifest)};\n`
		);
	});

	test("exports undefined when prerender-manifest.json is absent", () => {
		mockFs({ "/app/.next": {} });

		compilePrerenderManifest(options);

		const outPath = getPrerenderManifestModulePath(options.outputDir);
		expect(readFileSync(outPath, "utf-8")).toBe("export const PrerenderManifest = undefined;\n");
	});

	test("fails the build when prerender-manifest.json is not valid JSON", () => {
		mockFs({
			"/app/.next/prerender-manifest.json": "{ not json",
		});

		expect(() => compilePrerenderManifest(options)).toThrow("Failed to parse the manifest");
	});
});
