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
