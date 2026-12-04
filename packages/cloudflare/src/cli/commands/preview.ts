import { existsSync } from "node:fs";
import path from "node:path";

import { loadConfig } from "@opennextjs/aws/adapters/config/util.js";
import { type BuildOptions, compareSemver, getPackagePath } from "@opennextjs/aws/build/helper.js";
import logger from "@opennextjs/aws/logger.js";
import type { Argv } from "yargs";

import { needsCacheComponentsScheduler } from "../build/patches/plugins/cache-components.js";
import { populateCache, withPopulateCacheOptions } from "./populate-cache.js";
import { getEnvFromPlatformProxy } from "./utils/helpers.js";
import { runWrangler } from "./utils/run-wrangler.js";
import type { WithWranglerArgs } from "./utils/utils.js";
import {
	getNormalizedOptions,
	printHeaders,
	readWranglerConfig,
	retrieveCompiledConfig,
	withWranglerPassthroughArgs,
} from "./utils/utils.js";

const minimumCacheComponentsWrangler = "4.171.0";

/** Checks the Wrangler version only for local previews that use the scheduler. */
function ensureLocalPreviewSupported(buildOpts: BuildOptions) {
	const nextDir = path.join(
		buildOpts.outputDir,
		"server-functions",
		"default",
		getPackagePath(buildOpts),
		".next"
	);
	// Read the config from the built Worker, since the source app may have changed since the build.
	if (
		!existsSync(path.join(nextDir, "required-server-files.json")) ||
		!needsCacheComponentsScheduler(buildOpts, loadConfig(nextDir))
	) {
		return;
	}

	// Use the same package manager and working directory as `wrangler dev`.
	const { success, stdout, stderr } = runWrangler(buildOpts, ["--version"], {
		logging: "none",
		// Wrangler's logger can hide the version even when the command succeeds.
		env: { WRANGLER_LOG: "log" },
	});
	const version = stdout.match(/^[ \t]*(\d+\.\d+\.\d+)[ \t]*\r?$/m)?.[1];
	if (!success || !version) {
		throw new Error(
			`Could not determine the Wrangler version for this local Cache Components preview.${stderr ? `\n${stderr.trim()}` : ""}`
		);
	}
	if (compareSemver(version, "<", minimumCacheComponentsWrangler)) {
		throw new Error(
			`Local Cache Components previews require Wrangler ${minimumCacheComponentsWrangler} or later. Found Wrangler ${version}.`
		);
	}
}

/**
 * Implementation of the `opennextjs-cloudflare preview` command.
 *
 * @param args
 */
export async function previewCommand(
	args: WithWranglerArgs<{ cacheChunkSize?: number; remote: boolean; rclone: boolean }>
): Promise<void> {
	printHeaders("preview");

	const { config } = await retrieveCompiledConfig();
	const buildOpts = getNormalizedOptions(config);

	if (!args.remote) ensureLocalPreviewSupported(buildOpts);

	const wranglerConfig = await readWranglerConfig(args);
	const envVars = await getEnvFromPlatformProxy(
		{
			configPath: args.wranglerConfigPath,
			environment: args.env,
		},
		buildOpts
	);

	await populateCache(
		buildOpts,
		config,
		wranglerConfig,
		{
			target: args.remote ? "remote" : "local",
			environment: args.env,
			wranglerConfigPath: args.wranglerConfigPath,
			cacheChunkSize: args.cacheChunkSize,
			useRclone: args.rclone,
			shouldUsePreviewId: args.remote,
		},
		envVars
	);

	const result = runWrangler(buildOpts, ["dev", ...args.wranglerArgs], { logging: "all" });

	if (!result.success) {
		logger.error(`Wrangler dev command failed${result.stderr ? `:\n${result.stderr}` : ""}`);
		process.exit(1);
	}
}

/**
 * Add the `preview` command to yargs configuration.
 *
 * Consumes 1 positional parameter.
 */
export function addPreviewCommand<T extends Argv>(y: T) {
	return y.command(
		"preview [args..]",
		"Preview a built OpenNext app with a Wrangler dev server",
		(c) =>
			withPopulateCacheOptions(c).option("remote", {
				type: "boolean",
				alias: "r",
				default: false,
				desc: "Run on the global Cloudflare network with access to production resources",
			}),
		(args) => previewCommand(withWranglerPassthroughArgs(args))
	);
}
