import { describe, expect, test } from "vitest";

import { getRouteKey } from "./createServerBundle.js";

describe("getRouteKey", () => {
	test("builds an app route key", () => {
		expect(getRouteKey("app", "blog/[slug]/page.js")).toBe("app/blog/[slug]/page");
	});

	test("uses posix separators for Windows paths", () => {
		expect(getRouteKey("app", "blog\\[slug]\\page.js")).toBe("app/blog/[slug]/page");
		expect(getRouteKey("pages", "api\\users\\index.js")).toBe("pages/api/users/index");
	});

	test("handles a route at the root", () => {
		expect(getRouteKey("app", "page.js")).toBe("app/page");
	});
});
