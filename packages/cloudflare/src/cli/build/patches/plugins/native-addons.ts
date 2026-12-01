import { isAbsolute, resolve } from "node:path";

import logger from "@opennextjs/aws/logger.js";
import type { PluginBuild } from "esbuild";

import { getModuleNotFoundCode } from "../../utils/module-not-found.js";

/**
 * Creates an ESBuild plugin replacing Node.js native addons (`.node` files) with a throwing module.
 *
 * workerd can not load native addons and ESBuild fails the build when one is required, even when
 * the package falls back on a JS implementation when it is missing (e.g. `ssh2` and `cpu-features`).
 * The `MODULE_NOT_FOUND` error makes such packages behave as if the addon was not installed.
 *
 * The files are matched after resolution: package entry points that are addons are replaced,
 * while `./foo.node` resolving to `foo.node.js` is left untouched.
 * Addons that are not built (e.g. when pnpm skips the install scripts) are replaced too.
 *
 * See https://github.com/opennextjs/opennextjs-cloudflare/issues/1226
 *
 * @returns The ESBuild plugin.
 */
export function stubNativeAddons() {
	// Breaks the loop when the plugin asks ESBuild to resolve a path
	const marker = {};

	return {
		name: "native-addons",

		setup: async (build: PluginBuild) => {
			// ESBuild fails on addons that can not be resolved (e.g. not built).
			// They are mapped to their expected path so that the `onLoad` hook replaces them.
			// Other paths and bare specifiers (e.g. a `foo.node` package) are left to ESBuild:
			// returning the result of `build.resolve` would lose the module type of the package.
			build.onResolve({ filter: /\.node$/ }, async ({ path, pluginData, ...options }) => {
				if (pluginData === marker || !(path.startsWith(".") || isAbsolute(path))) {
					return undefined;
				}
				const result = await build.resolve(path, { ...options, pluginData: marker });
				return result.errors.length > 0 ? { path: resolve(options.resolveDir, path) } : undefined;
			});

			// ESBuild loads each file once, so the warning is not repeated
			build.onLoad({ filter: /\.node$/, namespace: "file" }, ({ path }) => {
				logger.warn(`Native addon "${path}" is not supported on Workers, requiring it throws at runtime.`);
				return {
					contents: getModuleNotFoundCode(`Native addon "${path}" is not supported on Workers`),
					loader: "js",
				};
			});
		},
	};
}
