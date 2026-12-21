import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import mockFs from "mock-fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { compileIncludedFiles, getIncludedFilesModule } from "./compile-included-files.js";

function getBuildOpts(includeFiles?: string[]): BuildOptions {
	return {
		appPath: "/repo/apps/web",
		appBuildOutputPath: "/repo/apps/web",
		monorepoRoot: "/repo",
		outputDir: "/repo/apps/web/.open-next",
		config: { cloudflare: { includeFiles } },
	} as unknown as BuildOptions;
}

const outputPath = "/repo/apps/web/.open-next/server-functions/default";
const includedDir = path.join(outputPath, "apps/web/.cloudflare-included-files");

describe("compileIncludedFiles", () => {
	beforeEach(() => {
		mockFs({
			"/repo/apps/web": {
				assets: {
					"font.ttf": Buffer.from([0, 1, 0, 0]),
					"logo.png": Buffer.from([137, 80]),
					"notes.md": "notes",
				},
				content: { "post.md": "# post" },
			},
		});
	});

	afterEach(() => mockFs.restore());

	test("does nothing when no files are included", () => {
		expect(compileIncludedFiles(getBuildOpts(), outputPath)).toBeUndefined();
		expect(compileIncludedFiles(getBuildOpts([]), outputPath)).toBeUndefined();
		expect(existsSync(includedDir)).toBe(false);
	});

	test("does nothing when no files match", () => {
		expect(compileIncludedFiles(getBuildOpts(["assets/*.woff"]), outputPath)).toBeUndefined();
		expect(existsSync(includedDir)).toBe(false);
	});

	test("copies the matching files as data modules and generates the module", () => {
		const modulePath = compileIncludedFiles(getBuildOpts(["assets/*.{ttf,png}", "content/**"]), outputPath);

		expect(modulePath).toBe(path.join(includedDir, "index.mjs"));
		expect(readdirSync(includedDir).sort()).toEqual(["0.bin", "1.bin", "2.bin", "index.mjs"]);
		expect(readFileSync(path.join(includedDir, "0.bin"))).toEqual(Buffer.from([0, 1, 0, 0]));
		expect(readFileSync(path.join(includedDir, "2.bin"), "utf8")).toBe("# post");

		const code = readFileSync(modulePath!, "utf8");
		expect(code).toContain(`from "/repo/apps/web/.open-next/cloudflare-templates/included-files.js"`);
		expect(code).toContain(`"assets/font.ttf": file0,`);
		expect(code).toContain(`"assets/logo.png": file1,`);
		expect(code).toContain(`"content/post.md": file2,`);
		expect(code).not.toContain("notes.md");
	});
});

describe("getIncludedFilesModule", () => {
	test("generates the imports and the call", () => {
		expect(getIncludedFilesModule(["a.ttf", 'dir/b "quoted".txt'], "/templates/included-files.js"))
			.toMatchInlineSnapshot(`
			"import fs from "node:fs";
			import fsPromises from "node:fs/promises";
			import path from "node:path";
			import { patchFsForIncludedFiles } from "/templates/included-files.js";
			import file0 from "./0.bin";
			import file1 from "./1.bin";

			patchFsForIncludedFiles(fs, fsPromises, path, {
				"a.ttf": file0,
				"dir/b \\"quoted\\".txt": file1,
			});
			"
		`);
	});
});
