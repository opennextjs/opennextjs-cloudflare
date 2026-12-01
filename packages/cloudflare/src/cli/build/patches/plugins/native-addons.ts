import { isAbsolute, resolve } from "node:path";

import logger from "@opennextjs/aws/logger.js";
import type { PluginBuild } from "esbuild";

import { normalizePath } from "../../../utils/normalize-path.js";
import { getModuleNotFoundCode } from "../../utils/module-not-found.js";

/**
 * Creates an ESBuild plugin replacing Node.js native addons (`.node` files) with a throwing module.
 *
 * workerd can not load native addons and ESBuild fails the build when one is required, even when
 * the package falls back on a JS implementation when it is missing (i.e. `ssh2` and `cpu-features`).
 * The `MODULE_NOT_FOUND` error makes such packages behave as if the addon was not installed.
 *
 * See https://github.com/opennextjs/opennextjs-cloudflare/issues/1226
 *
 * @returns The ESBuild plugin.
 */
export function stubNativeAddons() {
	const namespace = "native-addon-stub";

	return {
		name: "native-addons",

		setup: async (build: PluginBuild) => {
			// Bare specifiers (i.e. a `foo.node` package) are not addons.
			// Paths are resolved so that same-named addons of different packages stay distinct.
			build.onResolve({ filter: /\.node$/ }, ({ path, resolveDir }) =>
				path.startsWith(".") || isAbsolute(path)
					? { path: normalizePath(resolve(resolveDir, path)), namespace }
					: undefined
			);

			// Called once per addon
			build.onLoad({ filter: /.*/, namespace }, ({ path }) => {
				logger.warn(`Native addon "${path}" is not supported on Workers, requiring it throws at runtime.`);
				return {
					contents: getModuleNotFoundCode(`Native addon "${path}" is not supported on Workers`),
					loader: "js",
				};
			});
		},
	};
}
