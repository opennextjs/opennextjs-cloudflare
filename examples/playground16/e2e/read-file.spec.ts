import { expect, test } from "@playwright/test";

// The files of the application traced by Next.js, and the ones listed in `cloudflare.includeFiles`, can be read with `node:fs`.
test("read files of the application with node:fs", async ({ request }) => {
	const response = await request.get("/api/read-file");
	expect(response.status()).toEqual(200);
	expect(await response.json()).toEqual({
		traced: "Read with node:fs\n",
		listed: "Listed in includeFiles\n",
	});
});

// `fs-reader` is in `serverExternalPackages`, its named ESM imports of `node:fs` are kept in the server bundle.
test("read files of the application from the named imports of an ESM dependency", async ({ request }) => {
	const response = await request.get("/api/read-file-esm");
	expect(response.status()).toEqual(200);
	const content = "Listed in includeFiles\n";
	expect(await response.json()).toEqual({
		existsSync: true,
		readFileSync: content,
		readFile: content,
		promises: content,
		fsPromises: content,
	});
});
