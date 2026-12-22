/**
 * Makes the files listed in `cloudflare.includeFiles` readable through `node:fs`.
 *
 * There is no file system with the files of the application in workerd: `/bundle` only contains
 * the modules of the Worker. The included files are uploaded as data modules and served from
 * memory by the functions patched here. Any other path is forwarded to the runtime.
 *
 * `fs` and `fs/promises` are patched in place: the code compiled by Next.js accesses them with
 * `require()`, which returns the same objects. The named ESM imports kept in the server bundle are
 * redirected to these objects at build time, see `patches/plugins/included-files.ts`.
 */

type Path = string | Buffer | URL | number | object;

type ReadOptions = string | { encoding?: string | null } | null | undefined;

// The subset of `node:fs` that is patched.
type FsPromises = { readFile(path: Path, options?: ReadOptions): Promise<unknown> };
type Fs = {
	promises: FsPromises;
	readFileSync(path: Path, options?: ReadOptions): unknown;
	readFile(path: Path, ...args: unknown[]): void;
	existsSync(path: Path): boolean;
};

type PathModule = { resolve(...paths: string[]): string };

/**
 * @param fs The default export of `node:fs`.
 * @param fsPromises The default export of `node:fs/promises`.
 * @param path The default export of `node:path`.
 * @param files The content of the included files, by path relative to the application.
 */
export function patchFsForIncludedFiles(
	fs: Fs,
	fsPromises: FsPromises,
	path: PathModule,
	files: Record<string, ArrayBuffer>
): void {
	// The paths are resolved on first use: the working directory is not known when the Worker starts.
	let filesByPath: Map<string, ArrayBuffer> | undefined;

	const find = (file: Path): ArrayBuffer | undefined => {
		// Do not rely on `path.resolve()` knowing the working directory: it did not match `process.cwd()` in workerd.
		const resolve = (name: string) => path.resolve(process.cwd(), name);
		filesByPath ??= new Map(Object.entries(files).map(([name, content]) => [resolve(name), content]));
		if (typeof file === "string") {
			return filesByPath.get(resolve(file));
		}
		if (file instanceof URL && file.protocol === "file:") {
			return filesByPath.get(resolve(decodeURIComponent(file.pathname)));
		}
		return undefined;
	};

	const read = (content: ArrayBuffer, options: ReadOptions | unknown): unknown => {
		// A copy, as the callers of `readFile` own the buffer they get.
		const buffer = Buffer.from(new Uint8Array(content));
		const encoding =
			typeof options === "string" ? options : (options as { encoding?: string | null } | null)?.encoding;
		return encoding ? buffer.toString(encoding as BufferEncoding) : buffer;
	};

	const { readFileSync, readFile, existsSync } = fs;

	fs.readFileSync = (file, options) => {
		const content = find(file);
		return content ? read(content, options) : readFileSync.call(fs, file, options);
	};

	fs.readFile = (file, ...args) => {
		const content = find(file);
		const callback = args.at(-1);
		if (!content || typeof callback !== "function") {
			return readFile.call(fs, file, ...args);
		}
		const data = read(content, args.length > 1 ? args[0] : undefined);
		queueMicrotask(() => callback(null, data));
	};

	fs.existsSync = (file) => find(file) !== undefined || existsSync.call(fs, file);

	const readFilePromise = fsPromises.readFile;
	fsPromises.readFile = async (file, options) => {
		const content = find(file);
		return content ? read(content, options) : readFilePromise.call(fsPromises, file, options);
	};

	// `fs.promises` is `fs/promises` on Node.js. It is a read-only module namespace in workerd,
	// replace it with the patched (and writable) default export of `fs/promises`.
	if (fs.promises !== fsPromises) {
		fs.promises = fsPromises;
	}
}
