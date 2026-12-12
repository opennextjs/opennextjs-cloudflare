import { type BuildOptions } from "@opennextjs/aws/build/helper.js";
import type { Unstable_Config as WranglerConfig } from "wrangler";

import { extractProjectEnvVars } from "../../utils/extract-project-env-vars.js";

export type WorkerEnvVar = Record<keyof CloudflareEnv, string | undefined>;

/**
 * Returns the env vars to use by the CLI.
 *
 * The environments variables are returned from a combination of `process.env`, wrangler config, and `.env*` files.
 *
 * Recommended usage on CI:
 *
 * - Add you secrets to `process.env` (i.e. `CF_ACCOUNT_ID`)
 * - Add public values to the wrangler config `wrangler.jsonc` (i.e. `R2_CACHE_PREFIX_ENV_NAME`)
 *
 * Note: `.dev.vars*` and `.env*` should not be checked in.
 *
 * Recommended usage for local dev:
 *
 * - Add you secrets to either a `.dev.vars*` or `.env*` file (i.e. `CF_ACCOUNT_ID`)
 * - Add public values to the wrangler config `wrangler.jsonc` (i.e. `R2_CACHE_PREFIX_ENV_NAME`)
 *
 * Note: `.env*` files are also used by `next dev` while `.dev.var*` files are only loaded by `wrangler`.
 *
 * Loading details:
 *
 * 1. The variables are first initialized from `process.env`
 * 2. They are then augmented/replaced with the string `vars` of the wrangler config (for the selected environment)
 *    and the variables of `.dev.vars.<environment>` or `.dev.vars` (next to the wrangler config).
 *    When the wrangler config declares `secrets`, only the `.dev.vars` keys that are config `vars` or required secrets are used.
 * 3. They are then augmented with variables from `.env*` files (existing values are not replaced).
 *
 * The bindings (KV, R2, Hyperdrive, Durable Objects, ...) are not instantiated: only the variables are read.
 *
 * @param wranglerConfig The wrangler config, as returned by `readWranglerConfig`
 * @param environment The wrangler environment (`--env`), used to select `.dev.vars.<environment>`
 * @param buildOpts Open Next build options
 * @returns the env vars
 */
export async function getEnvFromWranglerConfig(
	wranglerConfig: WranglerConfig,
	environment: string | undefined,
	buildOpts: BuildOptions
) {
	// 1. Start from `process.env`
	const envVars = process.env;

	const { unstable_getVarsForDev: getVarsForDev } = await import("wrangler");

	// 2. Apply the wrangler config `vars` and the `.dev.vars*` file.
	// This is what `getPlatformProxy` exposes as string bindings, without starting Miniflare
	// (which would fail for bindings that need a local setup, i.e. Hyperdrive).
	const vars = getVarsForDev(
		wranglerConfig.userConfigPath,
		// Next.js uses a different mechanism to load `.env*` files from wrangler.
		// An empty list prevents wrangler from loading them; they are handled in step 3.
		[],
		wranglerConfig.vars,
		environment,
		false,
		wranglerConfig.secrets
	);

	for (const [key, binding] of Object.entries(vars)) {
		if (typeof binding.value === "string") {
			// `json` vars can be objects; only consider string values
			envVars[key] = binding.value;
		}
	}

	// 3. Apply new vars from `.env*` files
	let mode: "production" | "development" | "test" = "production";
	if (envVars.NEXTJS_ENV === "development") {
		mode = "development";
	} else if (envVars.NEXTJS_ENV === "test") {
		mode = "test";
	}

	const dotEnvVars = extractProjectEnvVars(mode, buildOpts);

	for (const varName in dotEnvVars) {
		envVars[varName] ??= dotEnvVars[varName];
	}

	return envVars as unknown as WorkerEnvVar;
}

/**
 * Escape shell metacharacters.
 *
 * When `spawnSync` is invoked with `shell: true`, metacharacters need to be escaped.
 *
 * Based on https://github.com/ljharb/shell-quote/blob/main/quote.js
 *
 * @param arg
 * @returns escaped arg
 */
export function quoteShellMeta(arg: string) {
	if (process.platform === "win32") {
		if (arg.length === 0) {
			return '""';
		}
		const needsEscaping = /[&|<>^()%!"]/;
		const needsQuotes = /\s/.test(arg) || needsEscaping.test(arg);
		let escaped = arg.replace(/"/g, '""');
		if (/[&|<>^()%!]/.test(arg)) {
			escaped = escaped.replace(/[&|<>^()%!]/g, "^$&");
		}
		return needsQuotes ? `"${escaped}"` : escaped;
	}
	if (/["\s]/.test(arg) && !/'/.test(arg)) {
		return `'${arg.replace(/(['\\])/g, "\\$1")}'`;
	}
	if (/["'\s]/.test(arg)) {
		return `"${arg.replace(/(["\\$`!])/g, "\\$1")}"`;
	}
	return arg.replace(/([A-Za-z]:)?([#!"$&'()*,:;<=>?@[\\\]^`{|}])/g, "$1\\$2");
}
