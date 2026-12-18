import { expect, test } from "@playwright/test";

// See https://github.com/opennextjs/opennextjs-cloudflare/issues/1344
test.describe("large head", () => {
	test("the document starts with the doctype", async ({ request }) => {
		const res = await request.get("/large-head");
		const html = await res.text();
		expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
	});

	test("the page renders in standards mode", async ({ page }) => {
		await page.goto("/large-head");
		expect(await page.evaluate(() => document.compatMode)).toBe("CSS1Compat");
	});
});
