import { join } from "node:path";

import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import { getCrossPlatformPathRegex } from "@opennextjs/aws/utils/regex.js";
import type { Plugin } from "esbuild";

/**
 * ESBuild plugin replacing the Next.js `require-hook` module with an empty shim.
 *
 * The hook patches `Module.prototype.require` and `Module._resolveFilename`, which is not needed in the worker.
 * It is loaded via `./require-hook` from `next-server.js` and, since Next 16, via `next/dist/server/require-hook`
 * from `setup-node-env.external.js` (required by the compiled route runtimes).
 *
 * Only side-effect imports are shimmed: `../require-hook` and `../server/require-hook` are imported by build/dev code
 * that uses the module exports.
 *
 * @param options - The OpenNext build options.
 * @returns The esbuild plugin.
 */
export function shimRequireHook(options: BuildOptions): Plugin {
	const emptyShimPath = join(options.outputDir, "cloudflare-templates/shims/empty.js");
	return {
		name: "require-hook-shim",
		setup(build) {
			build.onResolve(
				{
					filter: getCrossPlatformPathRegex(String.raw`^(\./|next/dist/server/)require-hook(\.js)?$`, {
						escape: false,
					}),
				},
				() => ({
					path: emptyShimPath,
				})
			);
		},
	};
}
