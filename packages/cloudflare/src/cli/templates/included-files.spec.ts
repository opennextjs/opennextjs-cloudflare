import path from "node:path";

import { beforeEach, describe, expect, test, vi } from "vitest";

import { patchFsForIncludedFiles } from "./included-files.js";

const font = new Uint8Array([0, 1, 0, 0, 255]).buffer;
const text = new TextEncoder().encode("hello").buffer;

function createFs() {
	const promises = { readFile: vi.fn(async () => "native") };
	const fs = {
		promises,
		readFileSync: vi.fn(() => "native"),
		readFile: vi.fn((_path: unknown, ...args: unknown[]) =>
			(args.at(-1) as (...a: unknown[]) => void)(null, "native")
		),
		existsSync: vi.fn(() => false),
	};
	const native = { ...fs, promisesReadFile: promises.readFile };
	return { fs, native };
}

describe("patchFsForIncludedFiles", () => {
	let fs: ReturnType<typeof createFs>["fs"];
	let native: ReturnType<typeof createFs>["native"];

	beforeEach(() => {
		({ fs, native } = createFs());
		patchFsForIncludedFiles(fs, fs.promises, path, { "assets/font.ttf": font, "content/a b.txt": text });
	});

	test("reads an included file from the working directory", async () => {
		const file = path.join(process.cwd(), "assets/font.ttf");

		expect(fs.readFileSync(file)).toEqual(Buffer.from(font));
		await expect(fs.promises.readFile(file)).resolves.toEqual(Buffer.from(font));
		expect(fs.existsSync(file)).toBe(true);
		expect(native.readFileSync).not.toHaveBeenCalled();
		expect(native.promisesReadFile).not.toHaveBeenCalled();
	});

	test("reads relative paths and file URLs", () => {
		expect(fs.readFileSync("./assets/../assets/font.ttf")).toEqual(Buffer.from(font));
		const url = new URL(`file://${path.join(process.cwd(), "content/a b.txt").replaceAll(" ", "%20")}`);
		expect(fs.readFileSync(url, "utf8")).toBe("hello");
	});

	test("supports the encoding option", async () => {
		expect(fs.readFileSync("content/a b.txt", { encoding: "utf8" })).toBe("hello");
		await expect(fs.promises.readFile("content/a b.txt", "base64")).resolves.toBe("aGVsbG8=");
	});

	test("returns a copy of the content", () => {
		(fs.readFileSync("assets/font.ttf") as Buffer)[0] = 42;
		expect((fs.readFileSync("assets/font.ttf") as Buffer)[0]).toBe(0);
	});

	test("supports the callback API", async () => {
		const withOptions = await new Promise((resolve) =>
			fs.readFile("content/a b.txt", "utf8", (_error: unknown, data: unknown) => resolve(data))
		);
		expect(withOptions).toBe("hello");

		const withoutOptions = await new Promise((resolve) =>
			fs.readFile("assets/font.ttf", (_error: unknown, data: unknown) => resolve(data))
		);
		expect(withoutOptions).toEqual(Buffer.from(font));
		expect(native.readFile).not.toHaveBeenCalled();
	});

	test("forwards the other paths to the runtime", async () => {
		expect(fs.readFileSync("assets/other.ttf", "utf8")).toBe("native");
		expect(native.readFileSync).toHaveBeenCalledWith("assets/other.ttf", "utf8");

		await expect(fs.promises.readFile("/bundle/worker.js")).resolves.toBe("native");
		expect(fs.existsSync("assets/other.ttf")).toBe(false);
		expect(fs.readFileSync(3)).toBe("native");

		const data = await new Promise((resolve) =>
			fs.readFile("assets/other.ttf", (_error: unknown, data: unknown) => resolve(data))
		);
		expect(data).toBe("native");
	});

	test("replaces a read-only `fs.promises` with the patched `fs/promises`", async () => {
		const { fs } = createFs();
		// As in workerd, where `fs.promises` is a module namespace.
		fs.promises = Object.freeze({ readFile: vi.fn(async () => "native") });
		const fsPromises = { readFile: vi.fn(async () => "native") };
		patchFsForIncludedFiles(fs, fsPromises, path, { "assets/font.ttf": font });

		expect(fs.promises).toBe(fsPromises);
		await expect(fsPromises.readFile("assets/font.ttf")).resolves.toEqual(Buffer.from(font));
		await expect(fs.promises.readFile("assets/other.ttf")).resolves.toBe("native");
	});
});
