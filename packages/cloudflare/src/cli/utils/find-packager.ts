import { readFileSync } from "node:fs";
import path from "node:path";

import { compareSemver, findPackagerAndRoot } from "@opennextjs/aws/build/helper.js";

import type { PackagerDetails } from "../commands/utils/run-wrangler.js";

/**
 * Extracts the yarn version from a package.json `packageManager` field.
 *
 * Supports a plain version (`yarn@4.5.0`), a version with a Corepack hash (`yarn@4.5.0+sha512.abc`)
 * and a Corepack URL pin that contains the version as a path segment
 * (`yarn@https://repo.yarnpkg.com/4.5.0/packages/yarnpkg-cli/bin/yarn.js`).
 *
 * @param packageManager The `packageManager` field.
 * @returns The yarn version, or `undefined` when it is not yarn or the version can not be found.
 */
export function getYarnVersion(packageManager: string | undefined): string | undefined {
	if (!packageManager?.startsWith("yarn@")) return undefined;

	const spec = packageManager.slice("yarn@".length);

	return (/^v?(\d+(?:\.\d+){0,2})(?:[-+]|$)/.exec(spec) ?? /\/v?(\d+\.\d+\.\d+)\//.exec(spec))?.[1];
}

/**
 * Checks the package.json `packageManager` field to determine whether yarn modern (>= 4.0.0) is used.
 *
 * Yarn is considered classic when the version can not be determined.
 *
 * @param monorepoRoot The root directory of the monorepo, where the package.json is located.
 * @returns Whether yarn modern is used.
 */
function isYarnModern(monorepoRoot: string) {
	const packageJson: { packageManager?: string } = JSON.parse(
		readFileSync(path.join(monorepoRoot, "package.json"), "utf-8")
	);

	const version = getYarnVersion(packageJson.packageManager);
	return version ? compareSemver(version, ">=", "4.0.0") : false;
}

/**
 * Resolves the package manager details used to run wrangler.
 *
 * `@opennextjs/aws` reports every yarn version as `"yarn"`. Yarn >= 4.0.0 is reported here as `"yarn-modern"`,
 * every other yarn version as `"yarn"`.
 *
 * @param details The package manager and monorepo root as detected by `@opennextjs/aws`.
 * @returns The package manager details.
 */
export function getPackagerDetails({
	packager,
	monorepoRoot,
}: {
	packager: "npm" | "pnpm" | "yarn" | "bun";
	monorepoRoot: string;
}): PackagerDetails {
	return {
		packager: packager === "yarn" && isYarnModern(monorepoRoot) ? "yarn-modern" : packager,
		monorepoRoot,
	};
}

/**
 * Detects the package manager and monorepo root of a project.
 *
 * Yarn >= 4.0.0 is reported as `"yarn-modern"`, every other yarn version as `"yarn"`.
 *
 * @param appPath The application directory.
 * @returns The package manager details.
 */
export function findPackagerDetails(appPath: string): PackagerDetails {
	const { packager, root: monorepoRoot } = findPackagerAndRoot(appPath);

	return getPackagerDetails({ packager, monorepoRoot });
}
