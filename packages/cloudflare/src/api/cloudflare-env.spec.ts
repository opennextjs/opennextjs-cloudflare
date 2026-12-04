import path from "node:path";

import ts from "typescript";
import { describe, expect, test } from "vitest";

const packageDir = path.join(import.meta.dirname, "../..");
const apiDir = import.meta.dirname;

// Output of `wrangler types --env-interface CloudflareEnv --include-runtime=false` for a project
// that configures the `ASSETS` and `NEXT_INC_CACHE_R2_BUCKET` bindings.
const wranglerTypes = `
interface __BaseEnv_CloudflareEnv {
	NEXT_INC_CACHE_R2_BUCKET: R2Bucket;
	ASSETS: Fetcher;
}
declare namespace Cloudflare {
	interface Env extends __BaseEnv_CloudflareEnv {}
}
interface CloudflareEnv extends __BaseEnv_CloudflareEnv {}
`;

const withWranglerTypes = `
import type { CloudflareContext } from "./cloudflare-context.js";

declare const env: CloudflareContext["env"];

// Bindings configured by the project are required.
export const assets: Fetcher = env.ASSETS;
export const bucket: R2Bucket = env.NEXT_INC_CACHE_R2_BUCKET;

// Adapter bindings that are not configured stay optional.
export const maybeKv: KVNamespace | undefined = env.NEXT_INC_CACHE_KV;
// @ts-expect-error: \`NEXT_INC_CACHE_KV\` is \`KVNamespace | undefined\`
export const kv: KVNamespace = env.NEXT_INC_CACHE_KV;
`;

const withoutWranglerTypes = `
import type { CloudflareContext } from "./cloudflare-context.js";

declare const env: CloudflareContext["env"];

// Without generated types, every adapter binding is optional.
export const maybeAssets: Fetcher | undefined = env.ASSETS;
// @ts-expect-error: \`ASSETS\` is \`Fetcher | undefined\`
export const assets: Fetcher = env.ASSETS;
`;

/**
 * Type-checks the given virtual files, next to `cloudflare-context.ts`, the way a project does with
 * `skipLibCheck: false`, and returns the diagnostics reported in these files.
 */
function typeCheck(files: Record<string, string>): string[] {
	const configPath = path.join(packageDir, "tsconfig.json");
	const config = ts.readConfigFile(configPath, ts.sys.readFile);
	const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, packageDir);
	const compilerOptions: ts.CompilerOptions = { ...options, skipLibCheck: false, noEmit: true };

	const virtualFiles = new Map(
		Object.entries(files).map(([name, content]) => [path.join(apiDir, name), content])
	);
	const host = ts.createCompilerHost(compilerOptions);
	const { getSourceFile, fileExists, readFile } = host;
	host.fileExists = (fileName) => virtualFiles.has(path.resolve(fileName)) || fileExists(fileName);
	host.readFile = (fileName) => virtualFiles.get(path.resolve(fileName)) ?? readFile(fileName);
	host.getSourceFile = (fileName, languageVersion, ...rest) => {
		const content = virtualFiles.get(path.resolve(fileName));
		return content === undefined
			? getSourceFile(fileName, languageVersion, ...rest)
			: ts.createSourceFile(fileName, content, languageVersion, true);
	};

	const program = ts.createProgram([...virtualFiles.keys()], compilerOptions, host);

	return [...virtualFiles.keys()].flatMap((fileName) => {
		const sourceFile = program.getSourceFile(fileName);
		if (!sourceFile) {
			return [`${fileName} was not loaded`];
		}
		return [
			...program.getSyntacticDiagnostics(sourceFile),
			...program.getSemanticDiagnostics(sourceFile),
		].map(
			(diagnostic) =>
				`${path.basename(fileName)}: TS${diagnostic.code} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`
		);
	});
}

describe("CloudflareEnv", () => {
	test("is compatible with `wrangler types` when `skipLibCheck` is false", { timeout: 60_000 }, () => {
		expect(
			typeCheck({
				"__test-cloudflare-env.d.ts": wranglerTypes,
				"__test-with-wrangler-types.ts": withWranglerTypes,
			})
		).toEqual([]);
	});

	test("keeps the adapter bindings optional without `wrangler types`", { timeout: 60_000 }, () => {
		expect(typeCheck({ "__test-without-wrangler-types.ts": withoutWranglerTypes })).toEqual([]);
	});
});
