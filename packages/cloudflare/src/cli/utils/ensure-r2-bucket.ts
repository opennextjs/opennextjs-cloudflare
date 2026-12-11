import { findPackagerAndRoot } from "@opennextjs/aws/build/helper.js";
import logger from "@opennextjs/aws/logger.js";

import { type PackagerDetails, runWrangler } from "../commands/utils/run-wrangler.js";
import { askAccountSelection } from "./ask-account-selection.js";
import {
	CloudflareAPIError,
	type CloudflareAuth,
	cloudflareFetch,
	cloudflareFetchPages,
} from "./cloudflare-api.js";
import { isNonInteractiveOrCI } from "./is-interactive.js";

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Gets the authentication credentials for Cloudflare API calls.
 *
 * Checks the following sources in order:
 * 1. CLOUDFLARE_API_KEY + CLOUDFLARE_EMAIL environment variables (the global API key)
 * 2. CLOUDFLARE_API_TOKEN environment variable
 * 3. `wrangler auth token --json` (e.g. OAuth token from `wrangler login`)
 *
 * The global API key comes before the API token, like in wrangler, so this code and the wrangler
 * commands of `populate-cache` authenticate the same way when both are set.
 *
 * The environment variables are read directly instead of going through wrangler, because wrangler
 * versions older than 4.152.0 print nothing with a stricter `WRANGLER_LOG`.
 *
 * @param options The build options containing packager and monorepo root
 * @returns The auth credentials if available, undefined otherwise
 */
function getAuthCredentials(options: PackagerDetails): CloudflareAuth | undefined {
	if (process.env.CLOUDFLARE_API_KEY && process.env.CLOUDFLARE_EMAIL) {
		return { apiKey: process.env.CLOUDFLARE_API_KEY, apiEmail: process.env.CLOUDFLARE_EMAIL };
	}

	if (process.env.CLOUDFLARE_API_TOKEN) {
		return { apiToken: process.env.CLOUDFLARE_API_TOKEN };
	}

	const result = runWrangler(options, ["auth", "token", "--json"], { logging: "none" });
	if (!result.success) {
		// The output is not logged as it may contain a credential.
		logger.debug("`wrangler auth token --json` failed");
		return undefined;
	}

	if (!result.stdout.trim()) {
		logger.debug("`wrangler auth token --json` succeeded but printed nothing on stdout");
		return undefined;
	}

	try {
		const json = JSON.parse(result.stdout) as
			| { type: "oauth" | "api_token"; token: string }
			| { type: "api_key"; key: string; email: string };

		if (json.type === "api_key") {
			return { apiKey: json.key, apiEmail: json.email };
		}

		// Both "oauth" and "api_token" types have a token field
		if (json.token) {
			return { apiToken: json.token };
		}
		logger.debug("`wrangler auth token --json` output did not contain a token");
	} catch {
		// The parse error could echo fragments of the output, which may contain a credential.
		logger.debug("Could not parse the output of `wrangler auth token --json` as JSON");
	}

	return undefined;
}

/**
 * Gets the account ID for Cloudflare API calls.
 *
 * Tries the following sources in order:
 * 1. CLOUDFLARE_ACCOUNT_ID or CF_ACCOUNT_ID environment variable
 * 2. List accounts using the API, returning the sole account or prompting to choose if multiple exist
 *    (the prompt is only shown in interactive environments)
 *
 * @param auth The Cloudflare API credentials
 * @returns The account ID if available, undefined otherwise
 */
async function getAccountId(auth: CloudflareAuth): Promise<string | undefined> {
	const envAccountId = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID;
	if (envAccountId) {
		return envAccountId;
	}

	try {
		const accounts: { id: string; name: string }[] = [];
		for await (const account of cloudflareFetchPages(
			"/accounts",
			(result: { id: string; name: string }[]) => result,
			{ auth }
		)) {
			accounts.push({ id: account.id, name: account.name });
		}

		if (accounts.length === 0) {
			return undefined;
		}

		if (accounts.length === 1 && accounts[0]) {
			return accounts[0].id;
		}

		if (isNonInteractiveOrCI()) {
			// The selection prompt would hang waiting for input.
			logger.debug(`Found ${accounts.length} Cloudflare accounts but cannot prompt for a selection`);
			return undefined;
		}

		return await askAccountSelection(accounts);
	} catch {
		/* empty */
	}

	return undefined;
}

/**
 * Attempts to log in to Cloudflare via wrangler.
 *
 * @param options The build options containing packager and monorepo root
 * @returns true if login was successful, false otherwise
 */
function wranglerLogin(options: PackagerDetails): boolean {
	const result = runWrangler(options, ["login"], { logging: "all" });
	return result.success;
}

/**
 * Creates an R2 bucket if it doesn't already exist.
 *
 * If no auth credentials are available, falls back to wrangler login for OAuth authentication
 * (only in interactive environments, an error is returned otherwise).
 *
 * @param projectDir The project directory to detect the package manager
 * @param bucketName The name of the R2 bucket to create
 * @param jurisdiction Optional R2 bucket jurisdiction
 * @returns An object indicating success with the bucket name, or failure
 */
export async function ensureR2Bucket(
	projectDir: string,
	bucketName: string,
	jurisdiction?: string
): Promise<{ success: true; bucketName: string } | { success: false; error: string }> {
	try {
		const { packager, root: monorepoRoot } = findPackagerAndRoot(projectDir);
		const options = { packager, monorepoRoot };

		let authCredentials = getAuthCredentials(options);

		if (!authCredentials && isNonInteractiveOrCI()) {
			// `wrangler login` would hang waiting for a browser flow.
			const error =
				"No Cloudflare credentials found. Set `CLOUDFLARE_API_TOKEN` (or `CLOUDFLARE_API_KEY` and `CLOUDFLARE_EMAIL`) to create the R2 bucket in a non-interactive environment.";
			logger.warn(error);
			return { success: false, error };
		}

		// If no credentials available, fall back to wrangler login
		if (!authCredentials) {
			const loginSuccess = wranglerLogin(options);
			if (!loginSuccess) {
				return { success: false, error: "wrangler login failed" };
			}

			// Get credentials after login
			authCredentials = getAuthCredentials(options);
			if (!authCredentials) {
				return { success: false, error: "Could not determine Cloudflare auth credentials after login" };
			}
		}

		const accountId = await getAccountId(authCredentials);
		if (!accountId) {
			return {
				success: false,
				error: "Could not determine Cloudflare account ID, set `CLOUDFLARE_ACCOUNT_ID` to select the account",
			};
		}

		const bucketsPath = `/accounts/${encodeURIComponent(accountId)}/r2/buckets`;
		const headers = { "cf-r2-jurisdiction": jurisdiction };

		// Check if bucket already exists
		try {
			await cloudflareFetch(`${bucketsPath}/${encodeURIComponent(bucketName)}`, {
				auth: authCredentials,
				headers,
			});
			// Bucket exists
			return { success: true, bucketName };
		} catch (error) {
			if (!(error instanceof CloudflareAPIError && error.status === 404)) {
				return {
					success: false,
					error: `Failed to check whether bucket exists: ${getErrorMessage(error)}`,
				};
			}
		}

		await cloudflareFetch(bucketsPath, {
			auth: authCredentials,
			method: "POST",
			body: { name: bucketName },
			headers,
		});

		return { success: true, bucketName };
	} catch (error) {
		return { success: false, error: getErrorMessage(error) };
	}
}
