import { chmodSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Makes sure every file under `dir` is readable by its owner.
 *
 * On Docker Desktop for Mac with the VirtioFS file sharing implementation, `fs.cpSync` can create
 * files with the `0200` (write-only) mode. Reading such a file fails with `EACCES`, and files later
 * copied from it with `fs.copyFileSync` inherit the broken mode, which makes esbuild fail with:
 * `Could not resolve "./open-next.config.mjs"`.
 *
 * The modes are only changed when the owner read bit is missing, so this is a no-op on regular
 * file systems.
 *
 * @see https://github.com/opennextjs/opennextjs-cloudflare/issues/930
 *
 * @param dir Directory to scan recursively.
 */
export function ensureFilesReadable(dir: string): void {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const entryPath = path.join(dir, entry.name);

		if (entry.isDirectory()) {
			ensureFilesReadable(entryPath);
		} else if (entry.isFile()) {
			const { mode } = statSync(entryPath);
			if ((mode & 0o400) === 0) {
				chmodSync(entryPath, mode | 0o644);
			}
		}
	}
}
