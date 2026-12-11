import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";

import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { shimRequireHook } from "./require-hook.js";

// Each module exports where it has been loaded from.
const fixture = {
	"node_modules/next/dist/server/require-hook.js": "require-hook",
	"out/cloudflare-templates/shims/empty.js": "shim",
};

let root: string;

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "require-hook-"));
	for (const [path, origin] of Object.entries(fixture)) {
		mkdirSync(join(root, dirname(path)), { recursive: true });
		writeFileSync(join(root, path), `module.exports = ${JSON.stringify(origin)};`);
	}
	for (const dir of ["server/lib", "build/adapter"]) {
		mkdirSync(join(root, "node_modules/next/dist", dir), { recursive: true });
	}
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

/**
 * Bundles `require(request)` from a directory inside `next/dist` with the plugin.
 *
 * @param request - The module request.
 * @param fromDir - The directory the request is made from, relative to `next/dist`.
 * @returns The value exported by the resolved module.
 */
async function requireFrom(request: string, fromDir: string) {
	const result = await build({
		stdin: {
			contents: `module.exports = require(${JSON.stringify(request)});`,
			resolveDir: join(root, "node_modules/next/dist", fromDir),
		},
		bundle: true,
		write: false,
		format: "cjs",
		platform: "node",
		logLevel: "silent",
		plugins: [shimRequireHook({ outputDir: join(root, "out") } as BuildOptions)],
	});

	const module = { exports: {} };
	runInNewContext(result.outputFiles[0]!.text, { module, exports: module.exports });
	return module.exports;
}

describe("shimRequireHook", () => {
	test.each([
		// `next-server.js`
		["./require-hook", "server"],
		// `setup-node-env.external.js` (Next 16+)
		["next/dist/server/require-hook", "build/adapter"],
		["next/dist/server/require-hook.js", "build/adapter"],
	])("shims `%s`", async (request, fromDir) => {
		expect(await requireFrom(request, fromDir)).toBe("shim");
	});

	// Build/dev code uses the exports of the hook.
	test.each([
		["../require-hook", "server/lib"],
		["../server/require-hook", "build"],
	])("does not shim `%s`", async (request, fromDir) => {
		expect(await requireFrom(request, fromDir)).toBe("require-hook");
	});
});
