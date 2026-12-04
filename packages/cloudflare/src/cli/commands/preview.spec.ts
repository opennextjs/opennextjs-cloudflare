import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { previewCommand } from "./preview.js";

const fixture = vi.hoisted(() => ({
	directory: "",
	adapterWrangler: "",
	appWrangler: "",
	previewLogLevel: "",
}));

vi.mock("wrangler/package.json", () => ({
	default: {
		get version() {
			return fixture.adapterWrangler;
		},
	},
}));

vi.mock("./utils/utils.js", () => ({
	retrieveCompiledConfig: async () => ({ config: {} }),
	getNormalizedOptions: () => ({
		appBuildOutputPath: fixture.directory,
		monorepoRoot: fixture.directory,
		outputDir: path.join(fixture.directory, ".open-next"),
		nextVersion: "16.4.5",
	}),
	readWranglerConfig: async () => ({}),
	printHeaders: () => {},
}));

vi.mock("./utils/helpers.js", () => ({ getEnvFromPlatformProxy: async () => ({}) }));
vi.mock("./populate-cache.js", () => ({ populateCache: async () => {} }));
vi.mock("./utils/run-wrangler.js", () => ({
	runWrangler: (_options: unknown, args: string[], options: { env?: Record<string, string> }) => {
		const logLevel = options.env?.WRANGLER_LOG ?? process.env.WRANGLER_LOG ?? "log";
		if (args[0] === "--version") {
			const stdout = logLevel === "warn" ? "" : `${fixture.appWrangler}\n`;
			return { success: true, stdout, stderr: "" };
		}
		fixture.previewLogLevel = logLevel;
		return { success: true, stdout: "", stderr: "" };
	},
}));

beforeEach(async () => {
	fixture.directory = await mkdtemp(path.join(tmpdir(), "opennext-preview-"));
	const nextDir = path.join(fixture.directory, ".open-next", "server-functions", "default", ".next");
	await mkdir(nextDir, { recursive: true });
	await writeFile(
		path.join(nextDir, "required-server-files.json"),
		JSON.stringify({ config: { cacheComponents: true } })
	);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(fixture.directory, { recursive: true, force: true });
});

const localPreviewArgs = { remote: false, rclone: false, wranglerArgs: [] };

it("starts a Cache Components preview when the app selects a supported Wrangler", async () => {
	fixture.adapterWrangler = "4.149.0";
	fixture.appWrangler = "4.171.0";

	await expect(previewCommand(localPreviewArgs)).resolves.toBeUndefined();
});

it("rejects an old app Wrangler even when the adapter resolves a newer copy", async () => {
	fixture.adapterWrangler = "4.171.0";
	fixture.appWrangler = "4.149.0";

	await expect(previewCommand(localPreviewArgs)).rejects.toThrow(
		"Local Cache Components previews require Wrangler 4.171.0 or later. Found Wrangler 4.149.0."
	);
});

it("starts a Cache Components preview with quiet Wrangler logging", async () => {
	fixture.appWrangler = "4.171.0";
	vi.stubEnv("WRANGLER_LOG", "warn");

	await expect(previewCommand(localPreviewArgs)).resolves.toBeUndefined();
	expect(fixture.previewLogLevel).toBe("warn");
});
