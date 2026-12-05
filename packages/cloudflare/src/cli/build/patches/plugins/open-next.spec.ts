import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import { buildSync } from "esbuild";
import { afterEach, describe, expect, test, vi } from "vitest";

import { cacheSetWaitUntilMinifiedRule, cacheSetWaitUntilRule } from "./open-next.js";

const require = createRequire(import.meta.url);

function applyWaitUntilPatch(code: string): string {
	return patchCode(patchCode(code, cacheSetWaitUntilRule), cacheSetWaitUntilMinifiedRule);
}

/** Compiles `@opennextjs/aws`'s `adapters/cache.js` the same way `compileCache` does. */
function compileCacheAdapter(): string {
	const { outputFiles } = buildSync({
		entryPoints: [require.resolve("@opennextjs/aws/adapters/cache.js")],
		external: ["next", "styled-jsx", "react", "@aws-sdk/*"],
		bundle: true,
		write: false,
		platform: "node",
		target: ["node18"],
		format: "cjs",
	});
	return outputFiles[0]!.text;
}

type Store = { pendingPromiseRunner: { add: (promise: Promise<void>) => void }; waitUntil?: unknown };
type SetCache = (
	this: { writeCache: () => Promise<void> },
	key: string,
	data: { kind: string }
) => Promise<void>;

async function setWithPendingWrite(store: Store, kind: string) {
	const module = { exports: {} as { default: { prototype: { set: SetCache } } } };
	new Function("module", "exports", "require", applyWaitUntilPatch(compileCacheAdapter()))(
		module,
		module.exports,
		require
	);
	vi.stubGlobal("openNextConfig", {});
	vi.stubGlobal("__openNextAls", { getStore: () => store });

	const write = new Promise<void>(() => {});
	let returned = false;
	void module.exports.default.prototype.set
		.call({ writeCache: () => write }, "key", { kind })
		.then(() => (returned = true));
	await new Promise((resolve) => setImmediate(resolve));
	return { write, returned };
}

describe("patchCacheSetWaitUntil", () => {
	afterEach(() => vi.unstubAllGlobals());

	test("patches the installed @opennextjs/aws Cache.set and is idempotent", () => {
		const cacheJsPath = require.resolve("@opennextjs/aws/adapters/cache.js");
		const source = readFileSync(cacheJsPath, "utf8");

		const patched = applyWaitUntilPatch(source);
		expect(patched).toContain("if (store?.waitUntil) {");
		expect(patched).toContain("store.waitUntil(writePromise);");
		expect(patched).toContain("} else if (store !== undefined) {");
		expect(patched).toContain("store.pendingPromiseRunner.add(writePromise);");
		// Applying a second time (or on a future @opennextjs/aws that ships the fix) is a no-op.
		expect(applyWaitUntilPatch(patched)).toBe(patched);
	});

	test("patches esbuild output using void 0", () => {
		const code = `
async set(key, data, ctx) {
  const store = globalThis.__openNextAls.getStore();
  const writePromise = this.writeCache(key, data, ctx);
  if (store !== void 0) {
    store.pendingPromiseRunner.add(writePromise);
  }
  if (data?.kind === "FETCH" || store === void 0) {
    await writePromise;
  }
}`;
		const patched = applyWaitUntilPatch(code);
		expect(patched).toContain("if (store?.waitUntil) {");
		expect(patched).toContain("store.waitUntil(writePromise);");
		expect(applyWaitUntilPatch(patched)).toBe(patched);
	});

	test("patches minified Cache.set output and is idempotent", () => {
		const code = `store!==void 0&&store.pendingPromiseRunner.add(writePromise),(data?.kind==="FETCH"||store===void 0)&&await writePromise;`;
		const patched = applyWaitUntilPatch(code);
		expect(patched).toContain(
			"(store?.waitUntil ? store.waitUntil(writePromise) : store !== undefined && store.pendingPromiseRunner.add(writePromise))"
		);
		expect(applyWaitUntilPatch(patched)).toBe(patched);
	});

	test("registers APP_PAGE writes with store.waitUntil without blocking the response", async () => {
		const waitUntil = vi.fn();
		const add = vi.fn();
		const { write, returned } = await setWithPendingWrite(
			{ pendingPromiseRunner: { add }, waitUntil },
			"APP_PAGE"
		);

		expect(returned).toBe(true);
		expect(waitUntil).toHaveBeenCalledWith(write);
		expect(add).not.toHaveBeenCalled();
	});

	test("falls back to pendingPromiseRunner when store.waitUntil is absent", async () => {
		const add = vi.fn();
		const { write, returned } = await setWithPendingWrite({ pendingPromiseRunner: { add } }, "APP_PAGE");

		expect(returned).toBe(true);
		expect(add).toHaveBeenCalledWith(write);
	});

	test("still awaits FETCH writes while registering them with waitUntil", async () => {
		const waitUntil = vi.fn();
		const add = vi.fn();
		const { write, returned } = await setWithPendingWrite(
			{ pendingPromiseRunner: { add }, waitUntil },
			"FETCH"
		);

		expect(returned).toBe(false);
		expect(waitUntil).toHaveBeenCalledWith(write);
		expect(add).not.toHaveBeenCalled();
	});
});
