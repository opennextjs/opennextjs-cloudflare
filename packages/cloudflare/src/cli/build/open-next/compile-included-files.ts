import fs from "node:fs";
import path from "node:path";

import { type BuildOptions, getPackagePath } from "@opennextjs/aws/build/helper.js";
import logger from "@opennextjs/aws/logger.js";
import { globSync } from "glob";

import { getOpenNextConfig } from "../../../api/config.js";
import { normalizePath } from "../../utils/normalize-path.js";

/**
 * Prepares the files listed in `cloudflare.includeFiles` to be read through `node:fs` in the Worker.
 *
 * Each file is copied with a `.bin` extension so that wrangler uploads it as a data module, and a
 * module patching `node:fs` to serve them is generated. That module must be injected in the server bundle.
 *
 * @param buildOpts Build options.
 * @param outputPath The directory of the server function.
 * @returns The path of the module to inject, `undefined` when no files are included.
 */
export function compileIncludedFiles(buildOpts: BuildOptions, outputPath: string): string | undefined {
	const patterns = getOpenNextConfig(buildOpts).cloudflare?.includeFiles ?? [];
	if (patterns.length === 0) {
		return undefined;
	}

	const files = globSync(patterns, {
		cwd: buildOpts.appPath,
		nodir: true,
		dot: true,
		windowsPathsNoEscape: true,
	})
		.map((file) => normalizePath(file))
		.sort();

	if (files.length === 0) {
		logger.warn(`No files match \`cloudflare.includeFiles\`: ${patterns.join(", ")}`);
		return undefined;
	}

	const outputDir = path.join(outputPath, getPackagePath(buildOpts), ".cloudflare-included-files");
	fs.mkdirSync(outputDir, { recursive: true });

	let size = 0;
	files.forEach((file, index) => {
		const source = path.join(buildOpts.appPath, file);
		size += fs.statSync(source).size;
		// `.bin` files are added to the Worker as data modules by wrangler.
		fs.copyFileSync(source, path.join(outputDir, `${index}.bin`));
	});

	const modulePath = path.join(outputDir, "index.mjs");
	fs.writeFileSync(
		modulePath,
		getIncludedFilesModule(files, path.join(buildOpts.outputDir, "cloudflare-templates/included-files.js"))
	);

	logger.info(
		`Included ${files.length} file(s) readable through \`node:fs\` (${Math.ceil(size / 1024)} KiB):\n${files.map((file) => ` - ${file}`).join("\n")}`
	);

	return modulePath;
}

/**
 * @param files The paths of the included files, relative to the application.
 * @param helperPath The path of the module exporting `patchFsForIncludedFiles`.
 * @returns The code of the module serving the files, they are expected to be next to it as `<index>.bin`.
 */
export function getIncludedFilesModule(files: string[], helperPath: string): string {
	return `import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { patchFsForIncludedFiles } from ${JSON.stringify(normalizePath(helperPath))};
${files.map((_, index) => `import file${index} from "./${index}.bin";`).join("\n")}

patchFsForIncludedFiles(fs, fsPromises, path, {
${files.map((file, index) => `\t${JSON.stringify(file)}: file${index},`).join("\n")}
});
`;
}
