import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { ensureFilesReadable } from "./ensure-readable.js";

describe("ensureFilesReadable", () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-readable-"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test.skipIf(process.platform === "win32")("makes write-only files readable", () => {
		const nested = path.join(dir, "nested");
		fs.mkdirSync(nested);
		const files = [path.join(dir, "open-next.config.mjs"), path.join(nested, "open-next.config.edge.mjs")];
		for (const file of files) {
			fs.writeFileSync(file, "export default {};");
			fs.chmodSync(file, 0o200);
		}

		ensureFilesReadable(dir);

		for (const file of files) {
			expect(fs.statSync(file).mode & 0o777).toBe(0o644);
			expect(fs.readFileSync(file, "utf8")).toBe("export default {};");
		}
	});

	test.skipIf(process.platform === "win32")("does not touch files that are already readable", () => {
		const file = path.join(dir, "cache.cjs");
		fs.writeFileSync(file, "");
		fs.chmodSync(file, 0o755);
		const chmodSpy = vi.spyOn(fs, "chmodSync");

		ensureFilesReadable(dir);

		expect(chmodSpy).not.toHaveBeenCalled();
		expect(fs.statSync(file).mode & 0o777).toBe(0o755);
	});
});
