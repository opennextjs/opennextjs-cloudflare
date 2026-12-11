import { readFileSync } from "node:fs";
import path from "node:path";

import { compareSemver, findPackagerAndRoot } from "@opennextjs/aws/build/helper.js";

import type { PackagerDetails } from "../commands/utils/run-wrangler.js";

/**
 * Checks the package.json `packageManager` field to determine whether yarn modern (>= 4.0.0) is used.
 *
 * @param monorepoRoot The root directory of the monorepo, where the package.json is located.
 * @returns Whether yarn modern is used.
 */
function isYarnModern(monorepoRoot: string) {
	const packageJson: { packageManager?: string } = JSON.parse(
		readFileSync(path.join(monorepoRoot, "package.json"), "utf-8")
	);

	if (!packageJson.packageManager?.startsWith("yarn")) return false;

	const [, version] = packageJson.packageManager.split("@");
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
