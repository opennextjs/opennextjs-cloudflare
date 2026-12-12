import { readFileSync } from "node:fs";
import path from "node:path";

import { compareSemver, findPackagerAndRoot } from "@opennextjs/aws/build/helper.js";

import type { PackagerDetails } from "../commands/utils/run-wrangler.js";

/**
 * Extracts the yarn version from a package.json `packageManager` field.
 *
 * Supports a plain version (`yarn@4.5.0`), a version with a Corepack hash (`yarn@4.5.0+sha512.abc`)
 * and a Corepack URL pin that contains the version as a path segment
 * (`yarn@https://repo.yarnpkg.com/4.5.0/packages/yarnpkg-cli/bin/yarn.js`, or a prerelease such as `4.0.0-rc.53`).
 * Prerelease suffixes are dropped, i.e. `4.0.0-rc.53` gives `4.0.0`.
 *
 * @param packageManager The `packageManager` field.
 * @returns The yarn version, or `undefined` when it is not yarn or the version can not be found.
 */
export function getYarnVersion(packageManager: string | undefined): string | undefined {
	if (!packageManager?.startsWith("yarn@")) return undefined;

	const spec = packageManager.slice("yarn@".length);

	return (/^v?(\d+(?:\.\d+){0,2})(?:[-+]|$)/.exec(spec) ??
		/\/v?(\d+\.\d+\.\d+)(?:-[^/]*)?\//.exec(spec))?.[1];
}

/**
 * Checks the package.json `packageManager` field to determine whether yarn modern (>= 4.0.0) is used.
 *
 * Yarn is considered classic when the version can not be determined, or the `package.json` can not be read.
 *
 * @param monorepoRoot The root directory of the monorepo, where the package.json is located.
 * @returns Whether yarn modern is used.
 */
function isYarnModern(monorepoRoot: string) {
	let packageJson: { packageManager?: string };
	try {
		// Strip a UTF-8 BOM, which yarn accepts but `JSON.parse` does not.
		const content = readFileSync(path.join(monorepoRoot, "package.json"), "utf-8").replace(/^\uFEFF/, "");
		packageJson = JSON.parse(content);
	} catch {
		// Detecting the yarn version must never break the build.
		return false;
	}

	const version = getYarnVersion(packageJson?.packageManager);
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
