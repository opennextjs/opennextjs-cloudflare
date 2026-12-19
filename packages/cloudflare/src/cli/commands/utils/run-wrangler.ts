import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

import { DEPLOYMENT_MAPPING_ENV_NAME } from "../../templates/skew-protection.js";

export type WranglerTarget = "local" | "remote";

export type WranglerCommandResult = {
	success: boolean;
	stdout: string;
	stderr: string;
};

type WranglerOptions = {
	target?: WranglerTarget;
	environment?: string;
	configPath?: string;
	logging?: "all" | "error" | "none";
	env?: Record<string, string>;
};

/**
 * Builds the wrangler `--env` flag. An empty value explicitly selects the top-level environment.
 */
export function getWranglerEnvArgs(env: string | undefined): string[] {
	if (env === undefined) {
		return [];
	}

	return env === "" ? ["--env="] : ["--env", env];
}

export function getWranglerDeploymentArgs(
	command: "deploy" | "upload",
	args: string[],
	deploymentMapping: Record<string, string> | undefined
): string[] {
	return [
		...(command === "upload" ? ["versions", "upload"] : ["deploy"]),
		...args,
		...(deploymentMapping
			? ["--var", `${DEPLOYMENT_MAPPING_ENV_NAME}:${JSON.stringify(deploymentMapping)}`]
			: []),
	];
}

/**
 * Runs the project's Wrangler CLI directly so the shell cannot reinterpret its arguments.
 *
 * Spawns a synchronous child process, appending the provided arguments and any flags derived
 * from the wrangler options.
 *
 * The `.env` file loading by wrangler is disabled to let the adapter handle environment variables.
 *
 * @param projectDir The project directory used to resolve Wrangler.
 * @param args The CLI arguments to pass to wrangler
 * @param wranglerOpts Optional configuration for the wrangler invocation.
 * @param wranglerOpts.target Whether to run wrangler in `"local"` or `"remote"` mode
 * @param wranglerOpts.environment The wrangler environment name
 * @param wranglerOpts.configPath Path to a wrangler configuration file
 * @param wranglerOpts.logging Controls stdio behavior:
 *   - `"all"` inherits stdin/stdout for interactive use,
 *   - `"error"` pipes all output and only displays it on failure,
 *   - `"none"` suppresses all output.
 *   When not specified, behaves the same as `"all"`.
 * @param wranglerOpts.env Additional environment variables to pass to the spawned process.
 * @returns The command result
 */
export function runWrangler(
	projectDir: string,
	args: string[],
	wranglerOpts: WranglerOptions = {}
): WranglerCommandResult {
	const noLogs = wranglerOpts.logging === "none";
	const shouldPipeLogs = wranglerOpts.logging === "error";

	const require = createRequire(import.meta.url);
	const manifest = require.resolve("wrangler/package.json", { paths: [projectDir, import.meta.dirname] });
	const { bin } = require(manifest) as { bin: { wrangler: string } };

	const result = spawnSync(
		process.execPath,
		[
			path.resolve(path.dirname(manifest), bin.wrangler),
			...args,
			...getWranglerEnvArgs(wranglerOpts.environment),
			...(wranglerOpts.configPath ? ["--config", wranglerOpts.configPath] : []),
			...(wranglerOpts.target ? [`--${wranglerOpts.target}`] : []),
		],
		{
			// Always pipe stderr so that we can capture it for inspection.
			// Keep stdin and stdout as "inherit" when not piping logs to maintain TTY detection
			// (wrangler checks `process.stdin.isTTY && process.stdout.isTTY` for interactive mode).
			stdio: shouldPipeLogs || noLogs ? ["ignore", "pipe", "pipe"] : ["inherit", "inherit", "pipe"],
			env: {
				...process.env,
				...wranglerOpts.env,
				// `.env` files are handled by the adapter.
				// Wrangler would load `.env.<wrangler env>` while we should load `.env.<process.env.NEXTJS_ENV>`
				// See https://opennext.js.org/cloudflare/howtos/env-vars
				CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
			},
		}
	);

	const success = result.status === 0;
	const stdout = result.stdout?.toString() ?? "";
	const stderr = result.stderr?.toString() ?? "";

	if (!noLogs) {
		// When not piping logs, stderr is captured but should still be visible to the user
		if (!shouldPipeLogs && stderr) {
			process.stderr.write(stderr);
		}

		if (!success && shouldPipeLogs) {
			process.stdout.write(stdout);
			process.stderr.write(stderr);
		}
	}

	return {
		success,
		stdout,
		stderr,
	};
}

export function isWranglerTarget(v: string | undefined): v is WranglerTarget {
	return !!v && ["local", "remote"].includes(v);
}
