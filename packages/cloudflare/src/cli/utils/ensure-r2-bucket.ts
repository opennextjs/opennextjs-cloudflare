import { findPackagerAndRoot } from "@opennextjs/aws/build/helper.js";

import { type PackagerDetails, runWrangler } from "../commands/utils/run-wrangler.js";
import { askAccountSelection } from "./ask-account-selection.js";
import {
	CloudflareAPIError,
	type CloudflareAuth,
	cloudflareFetch,
	cloudflareFetchPages,
} from "./cloudflare-api.js";

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Gets the authentication credentials for Cloudflare API calls.
 *
 * Uses `wrangler auth token --json` which checks the following sources in order:
 * 1. CLOUDFLARE_API_TOKEN environment variable
 * 2. CLOUDFLARE_API_KEY + CLOUDFLARE_EMAIL environment variables
 * 3. OAuth token from `wrangler login`
 *
 * @param options The build options containing packager and monorepo root
 * @returns The auth credentials if available, undefined otherwise
 */
function getAuthCredentials(options: PackagerDetails): CloudflareAuth | undefined {
	const result = runWrangler(options, ["auth", "token", "--json"], { logging: "none" });
	if (!result.success) {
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
	} catch {
		/* empty */
	}

	return undefined;
}

/**
 * Gets the account ID for Cloudflare API calls.
 *
 * Tries the following sources in order:
 * 1. CLOUDFLARE_ACCOUNT_ID or CF_ACCOUNT_ID environment variable
 * 2. List accounts using the API, returning the sole account or prompting to choose if multiple exist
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
 * If no auth credentials are available, falls back to wrangler login for OAuth authentication.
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
			return { success: false, error: "Could not determine Cloudflare account ID" };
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
