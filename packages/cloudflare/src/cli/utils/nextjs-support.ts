import * as buildHelper from "@opennextjs/aws/build/helper.js";
import logger from "@opennextjs/aws/logger.js";

import { MIN_WRANGLER_VERSION } from "./wrangler-version.js";

/**
 * Validates that the Next.js version is supported and checks wrangler compatibility.
 *
 * Logs a warning when the installed wrangler is older than `MIN_WRANGLER_VERSION`.
 *
 * Note: this function assumes that wrangler is installed.
 *
 * @param options.nextVersion The detected Next.js version string
 * @throws {Error} If the Next.js version is unsupported
 */
export async function ensureNextjsVersionSupported({
	nextVersion,
}: Pick<buildHelper.BuildOptions, "nextVersion">) {
	if (buildHelper.compareSemver(nextVersion, "<", "14.2.0")) {
		throw new Error("Next.js version unsupported, please upgrade to version 14.2 or greater.");
	}

	const {
		default: { version: wranglerVersion },
	} = await import("wrangler/package.json", { with: { type: "json" } });

	if (buildHelper.compareSemver(wranglerVersion, "<", MIN_WRANGLER_VERSION)) {
		logger.warn(
			`@opennextjs/cloudflare requires wrangler ${MIN_WRANGLER_VERSION} or greater (${wranglerVersion} detected).`
		);
	}
}
