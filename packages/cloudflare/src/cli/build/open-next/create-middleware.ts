// Copy-Edit of @opennextjs/aws packages/open-next/src/build/createMiddleware.ts (v4.3.1)
// Injects `sharePrerenderManifestPlugin` for external edge middleware so it shares
// `PrerenderManifest` with the server bundle.

import fs from "node:fs";
import path from "node:path";

import { loadFunctionsConfigManifest, loadMiddlewareManifest } from "@opennextjs/aws/adapters/config/util.js";
import { createMiddleware as awsCreateMiddleware } from "@opennextjs/aws/build/createMiddleware.js";
import { buildEdgeBundle, copyMiddlewareResources } from "@opennextjs/aws/build/edge/createEdgeBundle.js";
import * as buildHelper from "@opennextjs/aws/build/helper.js";
import { installDependencies } from "@opennextjs/aws/build/installDeps.js";
import logger from "@opennextjs/aws/logger.js";

import { sharePrerenderManifestPlugin } from "../patches/plugins/prerender-manifest.js";
import { getPrerenderManifestImportPath } from "./compile-prerender-manifest.js";

/**
 * Compiles the middleware bundle.
 *
 * Delegates Node.js and non-external middleware to `@opennextjs/aws`. For external edge
 * middleware, injects `sharePrerenderManifestPlugin` so the middleware imports
 * `PrerenderManifest` from `.open-next/cloudflare/prerender-manifest.mjs`.
 *
 * @param options Build options.
 * @param forceOnlyBuildOnce Force building only once.
 */
export async function createMiddleware(
	options: buildHelper.BuildOptions,
	{ forceOnlyBuildOnce = false } = {}
): Promise<void> {
	const { config, outputDir } = options;
	const buildOutputDotNextDir = path.join(options.appBuildOutputPath, ".next");

	const middlewareManifest = loadMiddlewareManifest(buildOutputDotNextDir);
	const edgeMiddlewareInfo = middlewareManifest.middleware["/"];
	const hasNodeMiddleware =
		!edgeMiddlewareInfo &&
		Boolean(loadFunctionsConfigManifest(buildOutputDotNextDir)?.functions["/_middleware"]);

	if (hasNodeMiddleware || !config.middleware?.external) {
		await awsCreateMiddleware(options, { forceOnlyBuildOnce });
		return;
	}

	logger.info("Bundling middleware function...");
	const outputPath = path.join(outputDir, "middleware");
	const outfile = path.join(outputPath, "handler.mjs");
	copyMiddlewareResources(options, edgeMiddlewareInfo, outputPath);
	fs.mkdirSync(outputPath, { recursive: true });
	buildHelper.copyOpenNextConfig(
		options.buildDir,
		outputPath,
		await buildHelper.isEdgeRuntime(config.middleware.override)
	);
	await buildEdgeBundle({
		entrypoint: path.join(options.openNextDistDir, "adapters", "middleware.js"),
		outfile,
		middlewareInfo: edgeMiddlewareInfo,
		options,
		overrides: {
			...config.middleware.override,
			originResolver: config.middleware.originResolver,
		},
		defaultConverter: "aws-cloudfront",
		includeCache: config.dangerous?.enableCacheInterception,
		additionalExternals: config.edgeExternals,
		onlyBuildOnce: forceOnlyBuildOnce === true,
		name: "middleware",
		additionalPlugins: () => [
			sharePrerenderManifestPlugin({
				nextDir: buildOutputDotNextDir,
				prerenderManifestImport: getPrerenderManifestImportPath(outfile, outputDir),
			}),
		],
	});
	installDependencies(outputPath, config.middleware?.install);
}
