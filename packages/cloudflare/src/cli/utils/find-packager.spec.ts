import mockFs from "mock-fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { findPackagerDetails, getYarnVersion } from "./find-packager.js";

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
		{ packageManager: "yarn@4.5.0+sha512.abc", expected: "yarn-modern" },
		{ packageManager: "yarn@1.22.22+sha512.abc", expected: "yarn" },
		{
			packageManager: "yarn@https://repo.yarnpkg.com/4.5.0/packages/yarnpkg-cli/bin/yarn.js",
			expected: "yarn-modern",
		},
		{ packageManager: "yarn@https://example.com/yarn.js", expected: "yarn" },
		{ packageManager: "yarn@garbage", expected: "yarn" },
		{ packageManager: "yarn", expected: "yarn" },
	])("should detect yarn as $expected for packageManager=$packageManager", ({ packageManager, expected }) => {
		setupProject("yarn.lock", { packageManager });

		expect(findPackagerDetails("/project")).toEqual({ packager: expected, monorepoRoot: "/project" });
	});

	it("should detect yarn modern when package.json starts with a UTF-8 BOM", () => {
		mockFs({
			"/project": {
				"yarn.lock": "",
				"package.json": `\uFEFF${JSON.stringify({ packageManager: "yarn@4.5.0" })}`,
			},
		});

		expect(findPackagerDetails("/project")).toEqual({ packager: "yarn-modern", monorepoRoot: "/project" });
	});

	it("should fall back to yarn classic when package.json can not be parsed", () => {
		mockFs({ "/project": { "yarn.lock": "", "package.json": "{ not json" } });

		expect(findPackagerDetails("/project")).toEqual({ packager: "yarn", monorepoRoot: "/project" });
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

describe("getYarnVersion", () => {
	it.each([
		{ packageManager: "yarn@4.5.0", expected: "4.5.0" },
		{ packageManager: "yarn@4.5.0+sha512.abc", expected: "4.5.0" },
		{ packageManager: "yarn@4.0.0-rc.1", expected: "4.0.0" },
		{
			packageManager: "yarn@https://repo.yarnpkg.com/4.5.0/packages/yarnpkg-cli/bin/yarn.js",
			expected: "4.5.0",
		},
		{ packageManager: "yarn@https://repo.yarnpkg.com/4.5.0/yarn.js#sha224.abc", expected: "4.5.0" },
		{
			packageManager: "yarn@https://repo.yarnpkg.com/4.0.0-rc.53/packages/yarnpkg-cli/bin/yarn.js",
			expected: "4.0.0",
		},
		{ packageManager: "yarn@https://example.com/yarn.js", expected: undefined },
		{ packageManager: "yarn@garbage", expected: undefined },
		{ packageManager: "yarn@4", expected: "4" },
		{ packageManager: "yarn@4.5", expected: "4.5" },
		{ packageManager: "yarn", expected: undefined },
		{ packageManager: "pnpm@10.0.0", expected: undefined },
		{ packageManager: undefined, expected: undefined },
	])("should return $expected for packageManager=$packageManager", ({ packageManager, expected }) => {
		expect(getYarnVersion(packageManager)).toBe(expected);
	});
});
