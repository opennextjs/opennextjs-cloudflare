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
 *
 * See https://github.com/opennextjs/opennextjs-cloudflare/issues/1226
 *
 * @returns The ESBuild plugin.
 */
export function stubNativeAddons() {
	return {
		name: "native-addons",

		setup: async (build: PluginBuild) => {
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
