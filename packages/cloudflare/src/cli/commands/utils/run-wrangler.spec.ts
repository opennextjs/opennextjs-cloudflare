import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { getWranglerEnvArgs, runWrangler } from "./run-wrangler.js";

vi.mock("node:child_process", { spy: true });

describe("getWranglerEnvArgs", () => {
	it.each([
		{ env: undefined, expected: [] },
		{ env: "staging", expected: ["--env", "staging"] },
		{ env: "", expected: ["--env="] },
	])("should return $expected for env=$env", ({ env, expected }) => {
		expect(getWranglerEnvArgs(env)).toEqual(expected);
	});
});

describe("runWrangler", () => {
	it("passes a literal config path and an empty environment to Wrangler", ({ onTestFinished }) => {
		const dir = mkdtempSync(path.join(tmpdir(), "open-next-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

		const configPath = path.join(dir, "Release! & %OPENNEXT_TEST_DIR%.jsonc");
		const output = path.join(dir, "bindings.d.ts");
		writeFileSync(
			configPath,
			JSON.stringify({
				name: "example",
				compatibility_date: "2025-01-01",
				vars: { FROM_LITERAL_CONFIG: "yes" },
			})
		);

		const result = runWrangler(
			dir,
			["types", output, "--include-runtime=false", "--include-main-module=false"],
			{
				configPath,
				environment: "",
				env: { OPENNEXT_TEST_DIR: "expanded", WRANGLER_SEND_METRICS: "false" },
				logging: "none",
			}
		);

		expect(result.success, result.stderr).toBe(true);
		expect(readFileSync(output, "utf8")).toContain("FROM_LITERAL_CONFIG:");
		expect(spawnSync).toHaveBeenCalledWith(
			process.execPath,
			expect.arrayContaining(["--env=", "--config", configPath]),
			expect.not.objectContaining({ shell: true })
		);
	});
});
