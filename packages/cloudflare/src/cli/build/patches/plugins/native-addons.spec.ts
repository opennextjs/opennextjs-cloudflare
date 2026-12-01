import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";

import logger from "@opennextjs/aws/logger.js";
import { build } from "esbuild";
import { afterAll, beforeAll, beforeEach, describe, expect, type MockInstance, test, vi } from "vitest";

import { stubNativeAddons } from "./native-addons.js";

let fixturesDir: string;

beforeAll(() => {
	// ESBuild reads the real file system (`mock-fs` can not be used) and reports real paths
	// (`tmpdir()` is a symlink on macOS)
	fixturesDir = realpathSync(mkdtempSync(path.join(tmpdir(), "native-addons-")));
	const files = {
		"build/Release/cpufeatures.node": "",
		// `type: module` makes `default` the `module.exports` of `cjs-dep`, despite its `__esModule` marker
		"node_modules/esm-pkg/package.json": JSON.stringify({ type: "module", main: "index.js" }),
		"node_modules/esm-pkg/index.js": `export { parse } from "./adapter.node";`,
		"node_modules/esm-pkg/adapter.node.js": `import dep from "cjs-dep"; export const parse = dep.parse;`,
		"node_modules/cjs-dep/index.js": `Object.defineProperty(exports, "__esModule", { value: true }); exports.parse = () => "parsed";`,
		// Mirrors `cpu-features` when its install script did not run: the addon is required outside of a `try`
		"node_modules/unbuilt-addon/index.js": `module.exports = require("./build/Release/addon.node");`,
		// Mirrors the `@swc/core-*` platform packages
		"node_modules/addon-pkg/package.json": JSON.stringify({ main: "addon.node" }),
		"node_modules/addon-pkg/addon.node": "",
	};
	for (const [file, contents] of Object.entries(files)) {
		const filePath = path.join(fixturesDir, file);
		mkdirSync(path.dirname(filePath), { recursive: true });
		writeFileSync(filePath, contents);
	}
});

afterAll(() => {
	rmSync(fixturesDir, { recursive: true, force: true });
});

/**
 * Bundles `contents` with the plugin and runs it.
 *
 * @param contents The code to bundle.
 * @returns `module.exports` of the bundle.
 */
async function bundleAndRun(contents: string): Promise<unknown> {
	const result = await build({
		stdin: { contents, resolveDir: fixturesDir },
		bundle: true,
		write: false,
		format: "cjs",
		platform: "node",
		logLevel: "silent",
		plugins: [stubNativeAddons()],
	});
	const module = { exports: {} };
	runInNewContext(result.outputFiles[0]!.text, { module, exports: module.exports });
	return module.exports;
}

describe("stubNativeAddons", () => {
	let warn: MockInstance<typeof logger.warn>;

	beforeEach(() => {
		warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	});

	test("throws MODULE_NOT_FOUND so that optional addons fall back", async () => {
		// Mirrors `cpu-features`, optionally required by `ssh2`
		const exports = await bundleAndRun(`
			try {
				module.exports = require("./build/Release/cpufeatures.node");
			} catch (error) {
				module.exports = { message: error.message, code: error.code };
			}
		`);

		expect(exports).toEqual({
			message: `Native addon "${path.join(fixturesDir, "build/Release/cpufeatures.node")}" is not supported on Workers`,
			code: "MODULE_NOT_FOUND",
		});
	});

	test("stubs a package whose entry point is an addon", async () => {
		const exports = await bundleAndRun(`
			try { require("addon-pkg"); } catch (error) { module.exports = error.code; }
		`);

		expect(exports).toBe("MODULE_NOT_FOUND");
	});

	test("stubs an addon that is not built", async () => {
		const exports = await bundleAndRun(`
			try { require("unbuilt-addon"); } catch (error) { module.exports = error.message; }
		`);

		expect(exports).toBe(
			`Native addon "${path.join(fixturesDir, "node_modules/unbuilt-addon/build/Release/addon.node")}" is not supported on Workers`
		);
	});

	test("does not change a `.node` specifier resolving to a JS file", async () => {
		const exports = await bundleAndRun(`module.exports = require("esm-pkg").parse();`);

		expect(exports).toBe("parsed");
		expect(warn).not.toHaveBeenCalled();
	});

	test("warns once per addon", async () => {
		await bundleAndRun(`
			try { require("./build/Release/cpufeatures.node"); } catch {}
			try { require("./build/Release/cpufeatures.node"); } catch {}
			try { require("addon-pkg"); } catch {}
		`);

		expect(warn).toHaveBeenCalledTimes(2);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining(path.join(fixturesDir, "build/Release/cpufeatures.node"))
		);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining(path.join(fixturesDir, "node_modules/addon-pkg/addon.node"))
		);
	});
});
