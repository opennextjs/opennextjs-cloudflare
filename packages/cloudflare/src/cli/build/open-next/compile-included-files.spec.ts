import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import mockFs from "mock-fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
	compileIncludedFiles,
	getIncludedFilesModule,
	getTracedFiles,
	MAX_TRACED_FILE_SIZE,
	MAX_TRACED_FILES_TOTAL_SIZE,
} from "./compile-included-files.js";

function getBuildOpts(includeFiles?: string[], includeTracedFiles?: boolean): BuildOptions {
	return {
		appPath: "/repo/apps/web",
		appBuildOutputPath: "/repo/apps/web",
		monorepoRoot: "/repo",
		outputDir: "/repo/apps/web/.open-next",
		config: { cloudflare: { includeFiles, includeTracedFiles } },
	} as unknown as BuildOptions;
}

const outputPath = "/repo/apps/web/.open-next/server-functions/default";
const includedDir = path.join(outputPath, "apps/web/.cloudflare-included-files");
const traceFile = "/repo/apps/web/.next/server/app/api/og/route.js.nft.json";

function trace(files: string[]) {
	return JSON.stringify({ version: 1, files });
}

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

	test("ignores the symbolic links to directories and the broken ones", () => {
		mockFs({
			"/repo/apps/web/assets": {
				"font.ttf": Buffer.from([0, 1, 0, 0]),
				icons: mockFs.symlink({ path: "/repo/apps/web/icons" }),
				"missing.ttf": mockFs.symlink({ path: "/repo/apps/web/missing.ttf" }),
			},
			"/repo/apps/web/icons": { "icon.svg": "<svg/>" },
		});

		const modulePath = compileIncludedFiles(getBuildOpts(["assets/*"]), outputPath);

		expect(readdirSync(includedDir).sort()).toEqual(["0.bin", "index.mjs"]);
		expect(readFileSync(modulePath!, "utf8")).toContain(`"assets/font.ttf": file0,`);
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

describe("traced files", () => {
	beforeEach(() => {
		mockFs({
			"/repo/apps/web": {
				assets: { "font.ttf": Buffer.from([0, 1, 0, 0]), "notes.md": "notes" },
				content: { "post.md": "# post" },
			},
			[traceFile]: trace(["../../../../../assets/font.ttf", "../../../../../assets/notes.md"]),
		});
	});

	afterEach(() => mockFs.restore());

	test("includes the traced files without any config", () => {
		const modulePath = compileIncludedFiles(getBuildOpts(), outputPath, [traceFile]);

		expect(readdirSync(includedDir).sort()).toEqual(["0.bin", "1.bin", "index.mjs"]);
		const code = readFileSync(modulePath!, "utf8");
		expect(code).toContain(`"assets/font.ttf": file0,`);
		expect(code).toContain(`"assets/notes.md": file1,`);
	});

	test("does not include the traced files when `includeTracedFiles` is false", () => {
		expect(compileIncludedFiles(getBuildOpts(undefined, false), outputPath, [traceFile])).toBeUndefined();

		const modulePath = compileIncludedFiles(getBuildOpts(["content/*"], false), outputPath, [traceFile]);
		expect(readFileSync(modulePath!, "utf8")).not.toContain("assets/");
	});

	test("merges the traced and the listed files", () => {
		const modulePath = compileIncludedFiles(getBuildOpts(["assets/*.ttf", "content/*"]), outputPath, [
			traceFile,
		]);

		expect(readdirSync(includedDir).sort()).toEqual(["0.bin", "1.bin", "2.bin", "index.mjs"]);
		const code = readFileSync(modulePath!, "utf8");
		expect(code).toContain(`"assets/font.ttf": file0,`);
		expect(code).toContain(`"assets/notes.md": file1,`);
		expect(code).toContain(`"content/post.md": file2,`);
	});
});

describe("getTracedFiles", () => {
	afterEach(() => mockFs.restore());

	test("only returns the small assets of the application", () => {
		mockFs({
			"/repo/apps/web": {
				assets: { "font.ttf": Buffer.from([0, 1, 0, 0]), "notes.md": "notes", "Logo.PNG": "" },
				"package.json": "{}",
				"tsconfig.json": "{}",
				".vscode": { "settings.json": "{}" },
				"big.json": Buffer.alloc(MAX_TRACED_FILE_SIZE + 1),
				node_modules: { pkg: { "data.json": "{}" } },
				lib: { "code.js": "", "mod.wasm": "" },
				".open-next": { assets: { "index.html": "" } },
				".next": { "routes-manifest.json": "{}" },
			},
			[traceFile]: trace([
				"../../../../../assets/font.ttf",
				"../../../../../assets/notes.md",
				"../../../../../assets/Logo.PNG",
				"../../../../../assets/missing.txt",
				"../../../../../assets",
				"../../../../../big.json",
				"../../../../../package.json",
				"../../../../../tsconfig.json",
				"../../../../../.vscode/settings.json",
				"../../../../../node_modules/pkg/data.json",
				"../../../../../lib/code.js",
				"../../../../../lib/mod.wasm",
				"../../../../../.open-next/assets/index.html",
				"../../../../routes-manifest.json",
				"../../../../../../shared/data.json",
				"route_client-reference-manifest.js",
			]),
			"/repo/apps/shared/data.json": "{}",
		});

		expect(getTracedFiles(getBuildOpts(), [traceFile, "/repo/missing.nft.json"], new Set())).toEqual([
			"assets/font.ttf",
			"assets/Logo.PNG",
			"assets/notes.md",
		]);
		expect(getTracedFiles(getBuildOpts(), [traceFile], new Set(["assets/font.ttf"]))).toEqual([
			"assets/Logo.PNG",
			"assets/notes.md",
		]);
	});

	test("stops at the total size limit", () => {
		const count = MAX_TRACED_FILES_TOTAL_SIZE / MAX_TRACED_FILE_SIZE + 1;
		const names = Array.from({ length: count }, (_, index) => `${index}.json`);
		mockFs({
			"/repo/apps/web": {
				data: Object.fromEntries(names.map((name) => [name, Buffer.alloc(MAX_TRACED_FILE_SIZE)])),
			},
			[traceFile]: trace(names.map((name) => `../../../../../data/${name}`)),
		});

		expect(getTracedFiles(getBuildOpts(), [traceFile], new Set())).toHaveLength(count - 1);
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
