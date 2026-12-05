import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "@opennextjs/aws/adapters/config/util.js";
import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import { build } from "esbuild";
import type { Unstable_Config } from "wrangler";

import { needsEventLoop } from "../patches/plugins/cache-components.js";

/**
 * Compiles the initialization code for the workerd runtime
 */
export async function compileInit(options: BuildOptions, wranglerConfig: Unstable_Config) {
	const currentDir = path.join(path.dirname(fileURLToPath(import.meta.url)));
	const templatesDir = path.join(currentDir, "../../templates");
	const initPath = path.join(templatesDir, "init.js");

	const nextConfig = loadConfig(path.join(options.appBuildOutputPath, ".next"));
	const basePath = nextConfig.basePath ?? "";
	const deploymentId = nextConfig.deploymentId ?? "";
	const trailingSlash = nextConfig.trailingSlash ?? false;

	await build({
		entryPoints: [initPath],
		outdir: path.join(options.outputDir, "cloudflare"),
		// The event loop and the logger are bundled in. `next-env.mjs` is written next to the output.
		bundle: true,
		external: ["./next-env.mjs"],
		minify: false,
		format: "esm",
		target: "esnext",
		platform: "node",
		define: {
			__BUILD_TIMESTAMP_MS__: JSON.stringify(Date.now()),
			__CACHE_COMPONENTS_EVENT_LOOP__: JSON.stringify(needsEventLoop(options, nextConfig)),
			__NEXT_BASE_PATH__: JSON.stringify(basePath),
			__ASSETS_RUN_WORKER_FIRST__: JSON.stringify(wranglerConfig.assets?.run_worker_first ?? false),
			__DEPLOYMENT_ID__: JSON.stringify(deploymentId),
			__TRAILING_SLASH__: JSON.stringify(trailingSlash),
		},
	});
}
