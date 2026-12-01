import path from "node:path";
import { runInNewContext } from "node:vm";

import logger from "@opennextjs/aws/logger.js";
import { build } from "esbuild";
import { beforeEach, describe, expect, type MockInstance, test, vi } from "vitest";

import { normalizePath } from "../../../utils/normalize-path.js";
import { stubNativeAddons } from "./native-addons.js";

const resolveDir = path.join(process.cwd(), "fixtures");

/**
 * Bundles `contents` with the plugin and runs it.
 *
 * @param contents The code to bundle.
 * @returns `module.exports` of the bundle.
 */
async function bundleAndRun(contents: string): Promise<unknown> {
	const result = await build({
		stdin: { contents, resolveDir },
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

		const addonPath = normalizePath(path.join(resolveDir, "build/Release/cpufeatures.node"));
		expect(exports).toEqual({
			message: `Native addon "${addonPath}" is not supported on Workers`,
			code: "MODULE_NOT_FOUND",
		});
	});

	test("warns once per addon", async () => {
		await bundleAndRun(`
			try { require("./a.node"); } catch {}
			try { require("./a.node"); } catch {}
			try { require("./b.node"); } catch {}
		`);

		expect(warn).toHaveBeenCalledTimes(2);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("/a.node"));
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("/b.node"));
	});

	test("does not stub bare specifiers", async () => {
		await expect(bundleAndRun(`require("foo.node");`)).rejects.toThrow(/Could not resolve "foo.node"/);
		expect(warn).not.toHaveBeenCalled();
	});
});
