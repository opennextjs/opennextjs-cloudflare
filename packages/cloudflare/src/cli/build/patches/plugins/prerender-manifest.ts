import path from "node:path";

import { openNextEdgePlugins } from "@opennextjs/aws/plugins/edge.js";
import { getCrossPlatformPathRegex } from "@opennextjs/aws/utils/regex.js";
import type { OnLoadArgs, OnLoadOptions, OnLoadResult, Plugin, PluginBuild } from "esbuild";

const SHARED_CONFIG_NAMESPACE = "opennext-cloudflare-shared-config";
const configImportFilter = /(?:^|\/)config(?:\/index(?:\.js)?)?$/;
const configIndexPathRegex = getCrossPlatformPathRegex("adapters/config/index.js", { escape: true });
const prerenderManifestExportRegex = /^[ \t]*export const PrerenderManifest = [^\r\n]*;[ \t]*$/gm;

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Marks the shared `PrerenderManifest` import specifier as external in esbuild.
 *
 * Uses an `onResolve` hook rather than esbuild's `external` option because relative paths
 * in `external` are matched against the working directory and can fail when the same
 * relative specifier is imported from nested files such as `node_modules/next/.../load-manifest.external.js`.
 *
 * @param prerenderManifestImport The relative import specifier to keep external.
 * @returns An esbuild plugin marking that specifier external.
 */
export function externalizePrerenderManifest(prerenderManifestImport: string): Plugin {
	const filter = new RegExp(`^${escapeRegExp(prerenderManifestImport)}$`);
	return {
		name: "externalize-prerender-manifest",
		setup(build) {
			build.onResolve({ filter }, () => ({
				path: prerenderManifestImport,
				external: true,
			}));
		},
	};
}

type EdgeConfigOnLoad = (
	args: OnLoadArgs
) => OnLoadResult | null | undefined | Promise<OnLoadResult | null | undefined>;

/**
 * Extracts the `adapters/config/index` `onLoad` callback registered by `@opennextjs/aws`'s
 * `openNextEdgePlugins` so we reuse its manifest loaders and `process.env` assignments without
 * duplicating them.
 */
function getAwsEdgeConfigLoader(nextDir: string): EdgeConfigOnLoad {
	let captured: EdgeConfigOnLoad | undefined;
	const edgePlugin = openNextEdgePlugins({ nextDir, isInCloudflare: true });

	const captureBuild = {
		onResolve() {},
		onLoad(options: OnLoadOptions, callback: EdgeConfigOnLoad) {
			if (options.filter.test("adapters/config/index.js")) {
				captured = callback;
			}
		},
	} as unknown as PluginBuild;

	edgePlugin.setup(captureBuild);

	if (!captured) {
		throw new Error("Failed to locate the adapters/config/index loader in openNextEdgePlugins");
	}
	return captured;
}

/**
 * Replaces the inlined `export const PrerenderManifest = ...;` line emitted by
 * `openNextEdgePlugins` with a re-export from the shared manifest module.
 *
 * Throws if the declaration is not found exactly once so upstream changes in
 * `@opennextjs/aws` fail the build instead of drifting silently.
 */
export function replacePrerenderManifestExport(contents: string, prerenderManifestImport: string): string {
	const matches = contents.match(prerenderManifestExportRegex);
	if (!matches || matches.length !== 1) {
		throw new Error(
			`Expected exactly 1 PrerenderManifest export in openNextEdgePlugins config output, found ${matches?.length ?? 0}`
		);
	}
	return contents.replace(
		prerenderManifestExportRegex,
		`import { PrerenderManifest } from ${JSON.stringify(prerenderManifestImport)};\nexport { PrerenderManifest };`
	);
}

/**
 * Wraps `@opennextjs/aws`'s `adapters/config/index` loader so `PrerenderManifest` is
 * imported from the shared `.open-next/cloudflare/prerender-manifest.mjs` module instead
 * of being inlined into both the middleware and server bundles.
 *
 * Uses a custom esbuild namespace and virtual path in `onResolve` so it works regardless
 * of whether this plugin is registered before or after `@opennextjs/aws`'s
 * `openNextEdgePlugins` (whose `onLoad` has no namespace filter).
 *
 * @param opts.nextDir Path to the `.next` directory.
 * @param opts.prerenderManifestImport Relative import specifier to the shared manifest module.
 * @returns An esbuild plugin.
 */
export function sharePrerenderManifestPlugin({
	nextDir,
	prerenderManifestImport,
}: {
	nextDir: string;
	prerenderManifestImport: string;
}): Plugin {
	const externalizePlugin = externalizePrerenderManifest(prerenderManifestImport);

	return {
		name: "share-prerender-manifest",
		setup(build) {
			externalizePlugin.setup(build);

			build.onResolve({ filter: configImportFilter }, async (args) => {
				if (args.pluginData === SHARED_CONFIG_NAMESPACE) {
					return undefined;
				}
				const resolved = await build.resolve(args.path, {
					kind: args.kind,
					resolveDir: args.resolveDir,
					pluginData: SHARED_CONFIG_NAMESPACE,
				});
				if (resolved.errors.length > 0 || !configIndexPathRegex.test(resolved.path)) {
					return undefined;
				}
				return {
					// Use a virtual path that does not match `openNextEdgePlugins`'s
					// `adapters/config/index` filter (which runs without a namespace filter).
					path: "opennext-cloudflare-shared-config",
					namespace: SHARED_CONFIG_NAMESPACE,
					pluginData: {
						resolvedPath: resolved.path,
						resolveDir: path.dirname(resolved.path),
					},
				};
			});

			build.onLoad({ filter: /.*/, namespace: SHARED_CONFIG_NAMESPACE }, async (args) => {
				const { resolvedPath, resolveDir } = args.pluginData as {
					resolvedPath: string;
					resolveDir: string;
				};
				const loadAwsConfig = getAwsEdgeConfigLoader(nextDir);
				const loaded = await loadAwsConfig({
					...args,
					path: resolvedPath,
					namespace: "file",
				});
				if (!loaded || typeof loaded.contents !== "string") {
					throw new Error("openNextEdgePlugins did not return string contents for adapters/config/index");
				}
				return {
					contents: replacePrerenderManifestExport(loaded.contents, prerenderManifestImport),
					resolveDir,
					loader: "js",
				};
			});
		},
	};
}
