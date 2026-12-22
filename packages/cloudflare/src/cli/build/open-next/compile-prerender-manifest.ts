import fs from "node:fs";
import path from "node:path";

import type { BuildOptions } from "@opennextjs/aws/build/helper.js";

import { normalizePath } from "../../utils/normalize-path.js";

const PRERENDER_MANIFEST_FILENAME = "prerender-manifest.mjs";

/**
 * Returns the path of the shared `PrerenderManifest` module in the OpenNext output directory.
 *
 * @param outputDir The `.open-next` output directory.
 * @returns The absolute (or workspace-relative) path to `cloudflare/prerender-manifest.mjs`.
 */
export function getPrerenderManifestModulePath(outputDir: string): string {
	return path.join(outputDir, "cloudflare", PRERENDER_MANIFEST_FILENAME);
}

/**
 * Returns the POSIX relative import specifier from a bundled output file to the shared
 * `PrerenderManifest` module.
 *
 * @param fromFile Path of the file importing the manifest (e.g. `middleware/handler.mjs`).
 * @param outputDir The `.open-next` output directory.
 * @returns A relative POSIX import specifier starting with `./` or `../`.
 */
export function getPrerenderManifestImportPath(fromFile: string, outputDir: string): string {
	const rel = normalizePath(path.relative(path.dirname(fromFile), getPrerenderManifestModulePath(outputDir)));
	return rel.startsWith(".") ? rel : `./${rel}`;
}

/**
 * Emits `.open-next/cloudflare/prerender-manifest.mjs` as a single shared ESM module.
 *
 * Without this, `PrerenderManifest` is inlined three times across the middleware bundle,
 * the OpenNext server bundle, and Next.js's `loadManifest` patch, tripling both bundle size
 * and live V8 heap for apps with many prerendered routes.
 *
 * @param buildOpts The OpenNext build options.
 * @throws If `prerender-manifest.json` exists but does not contain valid JSON.
 */
export function compilePrerenderManifest(buildOpts: BuildOptions): void {
	const outPath = getPrerenderManifestModulePath(buildOpts.outputDir);
	fs.mkdirSync(path.dirname(outPath), { recursive: true });

	const manifestPath = path.join(buildOpts.appBuildOutputPath, ".next", "prerender-manifest.json");
	if (!fs.existsSync(manifestPath)) {
		fs.writeFileSync(outPath, "export const PrerenderManifest = undefined;\n");
		return;
	}

	const manifestText = fs.readFileSync(manifestPath, "utf-8");
	let manifestJson: unknown;
	try {
		manifestJson = JSON.parse(manifestText);
	} catch (error) {
		throw new Error(`Failed to parse the manifest ${manifestPath}`, { cause: error });
	}

	fs.writeFileSync(outPath, `export const PrerenderManifest = ${JSON.stringify(manifestJson)};\n`);
}
