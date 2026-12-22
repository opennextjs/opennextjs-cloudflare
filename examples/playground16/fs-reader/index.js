import { existsSync, promises, readFile, readFileSync } from "node:fs";
import { readFile as readFilePromise } from "node:fs/promises";

// The package is in `serverExternalPackages`: these named imports are kept as is in the server bundle.
export async function read(file) {
	return {
		existsSync: existsSync(file),
		readFileSync: readFileSync(file, "utf8"),
		readFile: await new Promise((resolve, reject) =>
			readFile(file, "utf8", (error, data) => (error ? reject(error) : resolve(data)))
		),
		promises: await promises.readFile(file, "utf8"),
		fsPromises: await readFilePromise(file, "utf8"),
	};
}
