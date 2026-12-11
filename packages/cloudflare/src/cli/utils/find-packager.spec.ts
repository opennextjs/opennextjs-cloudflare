import mockFs from "mock-fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { findPackagerDetails } from "./find-packager.js";

describe("findPackagerDetails", () => {
	beforeEach(() => {
		mockFs.restore();
	});

	afterEach(() => mockFs.restore());

	function setupProject(lockFile: string, packageJson: Record<string, unknown>) {
		mockFs({
			"/project": {
				[lockFile]: "",
				"package.json": JSON.stringify(packageJson),
			},
		});
	}

	it.each([
		{ packageManager: "yarn@4.0.0", expected: "yarn-modern" },
		{ packageManager: "yarn@4.9.2", expected: "yarn-modern" },
		{ packageManager: "yarn@3.6.4", expected: "yarn" },
		{ packageManager: "yarn@1.22.22", expected: "yarn" },
		{ packageManager: undefined, expected: "yarn" },
	])("should detect yarn as $expected for packageManager=$packageManager", ({ packageManager, expected }) => {
		setupProject("yarn.lock", { packageManager });

		expect(findPackagerDetails("/project")).toEqual({ packager: expected, monorepoRoot: "/project" });
	});

	it.each([
		{ lockFile: "pnpm-lock.yaml", packager: "pnpm" },
		{ lockFile: "package-lock.json", packager: "npm" },
		{ lockFile: "bun.lock", packager: "bun" },
	])("should detect $packager from $lockFile", ({ lockFile, packager }) => {
		setupProject(lockFile, { packageManager: `${packager}@1.0.0` });

		expect(findPackagerDetails("/project")).toEqual({ packager, monorepoRoot: "/project" });
	});
});
