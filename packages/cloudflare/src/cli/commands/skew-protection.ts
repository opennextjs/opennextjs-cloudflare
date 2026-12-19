/**
 * We need to maintain a mapping of deployment id to worker version for skew protection.
 *
 * The mapping is used to request the correct version of the workers when Next attaches a deployment id to a request.
 *
 * The mapping is stored in a worker en var:
 *
 *   {
 *      latestDepId: "current",
 *      depIdx: "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
 *      depIdy: "yyyyyyyy-yyyy-yyyy-yyyy-yyyyyyyyyyyy",
 *      depIdz: "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz",
 *   }
 *
 * Note that the latest version is not known at build time as the version id only gets created on deployment.
 * This is why we use the "current" placeholder.
 *
 * When a new version is deployed:
 * - "current" is replaced with the latest version of the Worker
 * - a new entry is added for the new deployment id with the "current" version
 */

import path from "node:path";

import { loadConfig } from "@opennextjs/aws/adapters/config/util.js";
import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import logger from "@opennextjs/aws/logger.js";

import type { OpenNextConfig } from "../../api/index.js";
import { CURRENT_VERSION_ID, DEPLOYMENT_MAPPING_ENV_NAME } from "../templates/skew-protection.js";
import {
	CloudflareAPIError,
	type CloudflareAuth,
	cloudflareFetch,
	cloudflareFetchPages,
} from "../utils/cloudflare-api.js";
import type { WorkerEnvVar } from "./utils/helpers.js";

/** Maximum number of versions to list */
const MAX_NUMBER_OF_VERSIONS = 20;
/** Maximum age of versions to list */
const MAX_VERSION_AGE_DAYS = 7;
const MS_PER_DAY = 24 * 3600 * 1000;

/** Worker-version trigger types that produce a full upload (assets + code). */
const UPLOAD_TRIGGER_TYPES = new Set(["upload", "version_upload"]);

/** The fields used from the versions returned by the Workers versions API. */
type WorkerVersion = {
	id?: string;
	metadata?: { created_on?: string; annotations?: Record<string, string> };
	resources?: { bindings?: { name: string; type: string; text?: string }[] };
};

/**
 * Compute the deployment mapping for a deployment.
 *
 * @param buildOpts Build options
 * @param config OpenNext config
 * @param workerEnvVars Worker Environment variables (taken from the wrangler config files)
 * @returns Deployment mapping or undefined
 */
export async function getDeploymentMapping(
	buildOpts: BuildOptions,
	config: OpenNextConfig,
	workerEnvVars: WorkerEnvVar
): Promise<Record<string, string> | undefined> {
	if (config.cloudflare?.skewProtection?.enabled !== true) {
		return undefined;
	}

	// Note that `process.env` is spread after `workerEnvVars` since we do want
	// system environment variables to take precedence over the variables defined
	// in the wrangler config files
	const envVars = { ...workerEnvVars, ...process.env };

	const nextConfig = loadConfig(path.join(buildOpts.appBuildOutputPath, ".next"));
	const deploymentId = nextConfig.deploymentId;

	if (!deploymentId) {
		logger.error("Deployment ID should be set in the Next config when skew protection is enabled");
		process.exit(1);
		// helps TS narrow the type of deploymentId to string
		return;
	}

	if (!envVars.CF_WORKER_NAME) {
		logger.error("CF_WORKER_NAME should be set when skew protection is enabled");
		process.exit(1);
	}

	if (!envVars.CF_PREVIEW_DOMAIN) {
		logger.error("CF_PREVIEW_DOMAIN should be set when skew protection is enabled");
		process.exit(1);
	}

	if (!envVars.CF_WORKERS_SCRIPTS_API_TOKEN) {
		logger.error("CF_WORKERS_SCRIPTS_API_TOKEN should be set when skew protection is enabled");
		process.exit(1);
	}

	if (!envVars.CF_ACCOUNT_ID) {
		logger.error("CF_ACCOUNT_ID should be set when skew protection is enabled");
		process.exit(1);
	}

	const auth = { apiToken: envVars.CF_WORKERS_SCRIPTS_API_TOKEN! };
	const accountId = envVars.CF_ACCOUNT_ID!;
	const scriptName = envVars.CF_WORKER_NAME!;

	try {
		const deployedVersions = await listWorkerVersions(scriptName, {
			auth,
			accountId,
			maxNumberOfVersions: config.cloudflare?.skewProtection?.maxNumberOfVersions,
			afterTimeMs: config.cloudflare?.skewProtection?.maxVersionAgeDays
				? Date.now() - config.cloudflare?.skewProtection?.maxVersionAgeDays * MS_PER_DAY
				: undefined,
		});

		const existingMapping =
			deployedVersions.length === 0
				? {}
				: await getExistingDeploymentMapping(scriptName, deployedVersions[0]!.id, {
						auth,
						accountId,
					});

		if (deploymentId in existingMapping) {
			logger.error(
				`The deploymentId "${deploymentId}" has been used previously, update your next config and rebuild`
			);
			process.exit(1);
		}

		return updateDeploymentMapping(existingMapping, deployedVersions, deploymentId);
	} catch (error) {
		if (error instanceof CloudflareAPIError && (error.status === 401 || error.status === 403)) {
			throw new Error(
				`Skew protection could not read Worker versions (HTTP ${error.status}). ` +
					"Check that CF_WORKERS_SCRIPTS_API_TOKEN is valid and grants Workers Scripts:Read for CF_ACCOUNT_ID."
			);
		}
		throw error;
	}
}

/**
 * Update an existing deployment mapping:
 * - Replace the "current" version with the latest deployed version
 * - Add a "current" version for the current deployment ID
 * - Remove versions that are not passed in
 *
 * @param mapping Existing mapping
 * @param versions Versions ordered by descending time
 * @param deploymentId Deployment ID
 * @returns The updated mapping
 */
export function updateDeploymentMapping(
	mapping: Record<string, string>,
	versions: { id: string }[],
	deploymentId: string
): Record<string, string> {
	const newMapping: Record<string, string> = { [deploymentId]: CURRENT_VERSION_ID };
	const versionIds = new Set(versions.map((v) => v.id));

	for (const [deployment, version] of Object.entries(mapping)) {
		if (version === CURRENT_VERSION_ID && versions.length > 0) {
			newMapping[deployment] = versions[0]!.id;
		} else if (versionIds.has(version)) {
			newMapping[deployment] = version;
		}
	}

	return newMapping;
}

/**
 * Retrieve the deployment mapping from the last deployed worker.
 *
 * NOTE: it is retrieved from the DEPLOYMENT_MAPPING_ENV_NAME env var.
 *
 * @param scriptName The name of the worker script
 * @param versionId The version Id to retrieve
 * @param options.auth The Cloudflare API credentials
 * @param options.accountId The Cloudflare account id
 * @returns The deployment mapping
 */
async function getExistingDeploymentMapping(
	scriptName: string,
	versionId: string,
	options: {
		auth: CloudflareAuth;
		accountId: string;
	}
): Promise<Record<string, string>> {
	const bindings = (await getVersionDetail(scriptName, versionId, options)).resources?.bindings ?? [];

	for (const binding of bindings) {
		if (
			binding.name === DEPLOYMENT_MAPPING_ENV_NAME &&
			binding.type == "plain_text" &&
			binding.text !== undefined
		) {
			return JSON.parse(binding.text);
		}
	}

	return {};
}

/**
 * Builds the API path for a Worker script's versions endpoint.
 *
 * @param accountId The Cloudflare account id
 * @param scriptName The name of the worker script
 * @returns The URI-encoded versions path
 */
function workerVersionsPath(accountId: string, scriptName: string): string {
	return `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(scriptName)}/versions`;
}

/**
 * Retrieve the details of the version of a script.
 *
 * @param scriptName The name of the worker script
 * @param versionId The version Id to retrieve
 * @param options.auth The Cloudflare API credentials
 * @param options.accountId The Cloudflare account id
 * @returns The version information
 * @throws {CloudflareAPIError} When the API returns an error
 */
async function getVersionDetail(
	scriptName: string,
	versionId: string,
	options: {
		auth: CloudflareAuth;
		accountId: string;
	}
): Promise<WorkerVersion> {
	const { auth, accountId } = options;
	return await cloudflareFetch(
		`${workerVersionsPath(accountId, scriptName)}/${encodeURIComponent(versionId)}`,
		{ auth }
	);
}

/**
 * Retrieve the versions for the script.
 *
 * Returns an empty array if the worker has never been deployed (404).
 *
 * @param scriptName The name of the worker script
 * @param options.auth The Cloudflare API credentials
 * @param options.accountId The Cloudflare account id
 * @param options.afterTimeMs Only list versions more recent than this time - default to 7 days
 * @param options.maxNumberOfVersions The maximum number of versions to return - default to 20 versions
 * @returns A list of id and creation date ordered by descending creation date
 * @throws {CloudflareAPIError} When the API returns an error other than 404
 */
export async function listWorkerVersions(
	scriptName: string,
	options: {
		auth: CloudflareAuth;
		accountId: string;
		afterTimeMs?: number;
		maxNumberOfVersions?: number;
	}
): Promise<{ id: string; createdOnMs: number }[]> {
	const versions = [];
	const {
		auth,
		accountId,
		afterTimeMs = Date.now() - MAX_VERSION_AGE_DAYS * MS_PER_DAY,
		maxNumberOfVersions = MAX_NUMBER_OF_VERSIONS,
	} = options;

	try {
		for await (const version of cloudflareFetchPages(
			workerVersionsPath(accountId, scriptName),
			(result: { items?: WorkerVersion[] } | null) => result?.items,
			{ auth }
		)) {
			const id = version.id;
			const createdOn = version.metadata?.created_on;
			const triggeredBy = version.metadata?.annotations?.["workers/triggered_by"];

			if (id && createdOn) {
				const createdOnMs = new Date(createdOn).getTime();
				if (createdOnMs < afterTimeMs) {
					break;
				}
				// Skip metadata-only versions (e.g. secret/service_token triggers)
				// that lack the static assets bundle. Versions with no annotation
				// are kept for backward compatibility.
				if (triggeredBy !== undefined && !UPLOAD_TRIGGER_TYPES.has(triggeredBy)) {
					continue;
				}
				versions.push({ id, createdOnMs });
				if (versions.length >= maxNumberOfVersions) {
					break;
				}
			}
		}
	} catch (e) {
		if (e instanceof CloudflareAPIError && e.status === 404) {
			// The worker has not been deployed before, no previous versions.
			return [];
		}
		throw e;
	}

	return versions.sort((a, b) => b.createdOnMs - a.createdOnMs);
}
