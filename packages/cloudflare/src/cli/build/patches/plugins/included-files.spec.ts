import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { redirectFsImports } from "./included-files.js";

// Replaces the functions of the default exports, as `patchFsForIncludedFiles` does.
const PATCH = `
import fs from "node:fs";
import fsPromises from "node:fs/promises";
fs.existsSync = () => "patched existsSync";
fs.readFileSync = () => "patched readFileSync";
fs.readFile = (file, callback) => callback(null, "patched readFile");
fsPromises.readFile = async () => "patched promises.readFile";
`;

describe("redirectFsImports", () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(tmpdir(), "included-files-"));
	});

	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	/** Bundles the code with the patch injected, as `bundleServer` does, and returns what it logs as JSON. */
	async function run(code: string) {
		fs.writeFileSync(path.join(dir, "patch.mjs"), PATCH);
		fs.writeFileSync(path.join(dir, "dep.cjs"), `module.exports = require("fs");`);
		fs.writeFileSync(path.join(dir, "entry.mjs"), code);
		const outfile = path.join(dir, "out.mjs");
		await build({
			entryPoints: [path.join(dir, "entry.mjs")],
			inject: [path.join(dir, "patch.mjs")],
			plugins: [redirectFsImports()],
			// `require` is available in workerd
			banner: { js: `import { createRequire } from "node:module"; const require = createRequire("/");` },
			bundle: true,
			format: "esm",
			platform: "node",
			outfile,
		});
		return JSON.parse(execFileSync(process.execPath, [outfile], { encoding: "utf8" }));
	}

	test.each(["node:fs", "fs"])("named imports of `%s` use the patched functions", async (fsModule) => {
		expect(
			await run(`
				import { existsSync, promises, readFile, readFileSync as read } from "${fsModule}";
				import { readFile as readFilePromise } from "${fsModule}/promises";
				console.log(JSON.stringify([
					existsSync("a"),
					read("a"),
					await new Promise((resolve) => readFile("a", (_, data) => resolve(data))),
					await promises.readFile("a"),
					await readFilePromise("a"),
				]));
			`)
		).toEqual([
			"patched existsSync",
			"patched readFileSync",
			"patched readFile",
			"patched promises.readFile",
			"patched promises.readFile",
		]);
	});

	test("namespace, dynamic and re-exported imports use the patched functions", async () => {
		fs.writeFileSync(path.join(dir, "reexport.mjs"), `export { existsSync } from "node:fs";`);
		expect(
			await run(`
				import * as ns from "node:fs";
				import { existsSync } from "./reexport.mjs";
				const dynamic = await import("node:fs/promises");
				console.log(JSON.stringify([ns.readFileSync("a"), existsSync("a"), await dynamic.readFile("a")]));
			`)
		).toEqual(["patched readFileSync", "patched existsSync", "patched promises.readFile"]);
	});

	test("the other exports, the default export and `require` are the native modules", async () => {
		expect(
			await run(`
				import fs, { constants, statSync } from "node:fs";
				import fsPromises, { stat } from "node:fs/promises";
				import required from "./dep.cjs";
				console.log(JSON.stringify([
					statSync === fs.statSync,
					constants === fs.constants,
					stat === fsPromises.stat,
					fs === required,
					required.readFileSync("a"),
				]));
			`)
		).toEqual([true, true, true, true, "patched readFileSync"]);
	});
});
