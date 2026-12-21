import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Unstable_Config as WranglerConfig } from "wrangler";

import { getEnvFromWranglerConfig } from "./helpers.js";

const { getPlatformProxy, getVarsForDev } = vi.hoisted(() => ({
	getPlatformProxy: vi.fn(),
	getVarsForDev: vi.fn(),
}));

vi.mock("wrangler", async (importOriginal) => {
	const wrangler = await importOriginal<typeof import("wrangler")>();
	getVarsForDev.mockImplementation(wrangler.unstable_getVarsForDev);
	return { getPlatformProxy, unstable_getVarsForDev: getVarsForDev };
});

let appPath: string;
let buildOpts: BuildOptions;

function writeFiles(files: Record<string, string>) {
	for (const [name, content] of Object.entries(files)) {
		fs.writeFileSync(path.join(appPath, name), content);
	}
}

function makeConfig(config: Partial<WranglerConfig>): WranglerConfig {
	return {
		userConfigPath: path.join(appPath, "wrangler.jsonc"),
		vars: {},
		...config,
	} as WranglerConfig;
}

describe("getEnvFromWranglerConfig", () => {
	const originalEnv = process.env;

	beforeEach(() => {
		process.env = { FROM_PROCESS: "process", OVERRIDDEN: "process" };
		appPath = fs.mkdtempSync(path.join(os.tmpdir(), "helpers-spec-"));
		buildOpts = { appPath, monorepoRoot: appPath } as BuildOptions;
	});

	afterEach(() => {
		fs.rmSync(appPath, { recursive: true, force: true });
		process.env = originalEnv;
		vi.clearAllMocks();
	});

	it("merges the string config vars over process.env and ignores non-string vars", async () => {
		const env = await getEnvFromWranglerConfig(
			makeConfig({ vars: { OVERRIDDEN: "config", FROM_CONFIG: "config", OBJ: { a: 1 }, NUM: 1 } }),
			undefined,
			buildOpts
		);

		expect(env).toMatchObject({ FROM_PROCESS: "process", OVERRIDDEN: "config", FROM_CONFIG: "config" });
		expect(env).not.toHaveProperty("OBJ");
		expect(env).not.toHaveProperty("NUM");
	});

	it("does not start the platform proxy (bindings are not instantiated)", async () => {
		await getEnvFromWranglerConfig(
			makeConfig({
				vars: { FOO: "bar" },
				hyperdrive: [{ binding: "HYPERDRIVE", id: "0".repeat(32) }],
			}),
			undefined,
			buildOpts
		);

		expect(getPlatformProxy).not.toHaveBeenCalled();
		expect(getVarsForDev).toHaveBeenCalledWith(
			path.join(appPath, "wrangler.jsonc"),
			[],
			{ FOO: "bar" },
			undefined,
			false,
			undefined
		);
	});

	it("applies `.dev.vars` over config vars", async () => {
		writeFiles({ ".dev.vars": "OVERRIDDEN=dev-vars\nSECRET=dev-vars" });

		const env = await getEnvFromWranglerConfig(
			makeConfig({ vars: { OVERRIDDEN: "config" } }),
			undefined,
			buildOpts
		);

		expect(env).toMatchObject({ OVERRIDDEN: "dev-vars", SECRET: "dev-vars" });
	});

	it("uses `.dev.vars.<environment>` when it exists", async () => {
		writeFiles({ ".dev.vars": "SECRET=dev-vars", ".dev.vars.staging": "SECRET=staging" });

		const env = await getEnvFromWranglerConfig(makeConfig({}), "staging", buildOpts);

		expect(env.SECRET).toBe("staging");
	});

	it("only uses the declared `secrets` from `.dev.vars` when the config has `secrets`", async () => {
		writeFiles({ ".dev.vars": "SECRET=dev-vars\nUNDECLARED=dev-vars" });

		const env = await getEnvFromWranglerConfig(
			makeConfig({ secrets: { required: ["SECRET"] } }),
			undefined,
			buildOpts
		);

		expect(env.SECRET).toBe("dev-vars");
		expect(env).not.toHaveProperty("UNDECLARED");
	});

	it("uses `.env*` files to fill missing values only", async () => {
		writeFiles({
			".env": "FROM_PROCESS=dotenv\nFROM_CONFIG=dotenv\nFROM_DOTENV=dotenv",
			".env.development": "MODE=development",
			".dev.vars": "NEXTJS_ENV=development",
		});

		const env = await getEnvFromWranglerConfig(
			makeConfig({ vars: { FROM_CONFIG: "config" } }),
			undefined,
			buildOpts
		);

		expect(env).toMatchObject({
			FROM_PROCESS: "process",
			FROM_CONFIG: "config",
			FROM_DOTENV: "dotenv",
			// `NEXTJS_ENV` from `.dev.vars` selects the `.env.<mode>` files
			MODE: "development",
		});
	});
});
