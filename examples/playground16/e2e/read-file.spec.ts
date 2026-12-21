import { expect, test } from "@playwright/test";

// A file of the application listed in `cloudflare.includeFiles` can be read with `node:fs`.
test("read an included file with node:fs", async ({ request }) => {
	const response = await request.get("/api/read-file");
	expect(response.status()).toEqual(200);
	expect(await response.text()).toEqual("Read with node:fs\n");
});
