import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import { applyRule, parseCode, patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import type { NextConfig } from "@opennextjs/aws/types/next-types.js";
import { describe, expect, test } from "vitest";

import { minifiedRule, patchPostponedCacheHeader, rule } from "./postponed-cache-header.js";

// The server chunk of the app-page template, Next.js 16.4.6 (Turbopack, minified, one statement)
const minified164 = `aJ&&!aK&&ay&&r.setHeader(z.NEXT_NAV_DEPLOYMENT_ID_HEADER,ay),a1&&!aY&&(!o||aI)&&(P||r.setHeader("x-nextjs-cache",aB?"REVALIDATED":m.isMiss?"MISS":m.isStale?"STALE":"HIT"),r.setHeader(u.NEXT_IS_PRERENDER_HEADER,"1"));`;

// The same statement, Next.js 16.5.0
const minified165 = `aL&&!aN&&aA&&s.setHeader(A.NEXT_NAV_DEPLOYMENT_ID_HEADER,aA),a6&&!m&&(!v||aK)&&(S||s.setHeader("x-nextjs-cache",aD?"REVALIDATED":t.isMiss?"MISS":t.isStale?"STALE":"HIT"),s.setHeader(u.NEXT_IS_PRERENDER_HEADER,"1"));`;

// The same statement, Next.js 16.2.12 (one copy per page)
const minified162 = `az&&!aA&&ao&&O.setHeader(w.NEXT_NAV_DEPLOYMENT_ID_HEADER,ao),aO&&!aL&&(!m||ay)&&(V||O.setHeader("x-nextjs-cache",ar?"REVALIDATED":l.isMiss?"MISS":l.isStale?"STALE":"HIT"),O.setHeader(r.NEXT_IS_PRERENDER_HEADER,"1"));`;

// next/dist/build/templates/app-page-runtime.js, Next.js 16.5.0 (not minified)
const template165 = `
if (isSSG && // If we served a static response, we should set the cache headers
// regardless of whether it was a prefetch or navigation request.
!isDynamicRSCResponse && (!didPostpone || isStaticPrefetchRequest)) {
    if (!isMinimalMode) {
        // set x-nextjs-cache header to match the header
        // we set for the image-optimizer
        res.setHeader('x-nextjs-cache', isOnDemandRevalidate ? 'REVALIDATED' : cacheEntry.isMiss ? 'MISS' : cacheEntry.isStale ? 'STALE' : 'HIT');
    }
    // Set a header used by the client router to signal the response is static
    // and should respect the \`static\` cache staleTime value.
    res.setHeader(_approuterheaders.NEXT_IS_PRERENDER_HEADER, '1');
}
const { value: cachedData } = cacheEntry;
`;

// next/dist/build/templates/app-page-runtime.js, Next.js 16.5.0 (Turbopack, serverMinification: false)
const turbopackUnminified165 = template165.replace(
	"_approuterheaders.NEXT_IS_PRERENDER_HEADER",
	'__TURBOPACK__imported__module__51084__["NEXT_IS_PRERENDER_HEADER"]'
);

type Flags = { ssg: boolean; dynamic: boolean; postponed: boolean; prefetch: boolean; minimal: boolean };

/** Runs a shape of the statement and returns the headers it sets. */
const shapes = {
	minified164: {
		code: minified164,
		run: (code: string, f: Flags) =>
			headersOf(["a1", "aY", "o", "aI", "P", "aB", "m", "aJ", "aK", "ay", "z", "u"], code, (r) => [
				f.ssg,
				f.dynamic,
				f.postponed,
				f.prefetch,
				f.minimal,
				false,
				{ isMiss: false, isStale: true },
				false,
				false,
				"",
				{},
				consts,
				r,
			]),
	},
	minified165: {
		code: minified165,
		run: (code: string, f: Flags) =>
			headersOf(
				["a6", "m", "v", "aK", "S", "aD", "t", "aL", "aN", "aA", "A", "u"],
				code,
				(s) => [
					f.ssg,
					f.dynamic,
					f.postponed,
					f.prefetch,
					f.minimal,
					false,
					{ isMiss: false, isStale: true },
					false,
					false,
					"",
					{},
					consts,
					s,
				],
				"s"
			),
	},
	minified162: {
		code: minified162,
		run: (code: string, f: Flags) =>
			headersOf(
				["aO", "aL", "m", "ay", "V", "ar", "l", "az", "aA", "ao", "w", "r"],
				code,
				(O) => [
					f.ssg,
					f.dynamic,
					f.postponed,
					f.prefetch,
					f.minimal,
					false,
					{ isMiss: false, isStale: true },
					false,
					false,
					"",
					{},
					consts,
					O,
				],
				"O"
			),
	},
	template165: {
		code: template165,
		run: (code: string, f: Flags) =>
			headersOf(
				[
					"isSSG",
					"isDynamicRSCResponse",
					"didPostpone",
					"isStaticPrefetchRequest",
					"isMinimalMode",
					"isOnDemandRevalidate",
					"cacheEntry",
					"_approuterheaders",
				],
				code,
				(res) => [
					f.ssg,
					f.dynamic,
					f.postponed,
					f.prefetch,
					f.minimal,
					false,
					{ isMiss: false, isStale: true },
					consts,
					res,
				],
				"res"
			),
	},
	turbopackUnminified165: {
		code: turbopackUnminified165,
		run: (code: string, f: Flags) =>
			headersOf(
				[
					"isSSG",
					"isDynamicRSCResponse",
					"didPostpone",
					"isStaticPrefetchRequest",
					"isMinimalMode",
					"isOnDemandRevalidate",
					"cacheEntry",
					"__TURBOPACK__imported__module__51084__",
				],
				code,
				(res) => [
					f.ssg,
					f.dynamic,
					f.postponed,
					f.prefetch,
					f.minimal,
					false,
					{ isMiss: false, isStale: true },
					consts,
					res,
				],
				"res"
			),
	},
};

const consts = { NEXT_IS_PRERENDER_HEADER: "x-nextjs-prerender" };

const buildOptions = (nextVersion: string) => ({ nextVersion }) as BuildOptions;

function headersOf(
	names: string[],
	code: string,
	args: (res: { setHeader: (name: string, value: string) => void }) => unknown[],
	resName = "r"
) {
	const headers: Record<string, string> = {};
	const res = { setHeader: (name: string, value: string) => void (headers[name] = value) };
	new Function(...names, resName, code)(...args(res));
	return headers;
}

const document: Flags = { ssg: true, dynamic: false, postponed: false, prefetch: false, minimal: false };

describe("patchPostponedCacheHeader", () => {
	describe.each(Object.entries(shapes))("%s", (_name, { code, run }) => {
		const patched = patchCode(patchCode(code, minifiedRule), rule);

		test("before the patch, a postponed document has no cache header", () => {
			expect(run(code, { ...document, postponed: true })).toEqual({});
		});

		test("a postponed document gets the cache header, and only that header", () => {
			expect(run(patched, { ...document, postponed: true })).toEqual({ "x-nextjs-cache": "STALE" });
		});

		test("every other case is unchanged", () => {
			for (const ssg of [true, false]) {
				for (const dynamic of [true, false]) {
					for (const postponed of [true, false]) {
						for (const prefetch of [true, false]) {
							for (const minimal of [true, false]) {
								const flags = { ssg, dynamic, postponed, prefetch, minimal };
								if (ssg && !dynamic && postponed && !prefetch && !minimal) continue;
								expect(run(patched, flags), JSON.stringify(flags)).toEqual(run(code, flags));
							}
						}
					}
				}
			}
		});

		test("edits once, and not its own output", () => {
			const edits = (source: string) =>
				applyRule(minifiedRule, parseCode(source)).edits.length +
				applyRule(rule, parseCode(source)).edits.length;
			expect(edits(code)).toBe(1);
			expect(edits(patched)).toBe(0);
		});
	});

	test("does not match a guard that sets other headers", () => {
		const other = minified164.replace('"x-nextjs-cache"', '"x-other"');
		const otherTemplate = template165.replace("NEXT_IS_PRERENDER_HEADER", "NEXT_DID_POSTPONE_HEADER");
		expect(applyRule(minifiedRule, parseCode(other)).edits).toHaveLength(0);
		expect(applyRule(rule, parseCode(otherTemplate)).edits).toHaveLength(0);
	});

	test("looks at the server chunks of the app", () => {
		const [{ pathFilter }] = patchPostponedCacheHeader(buildOptions("16.4.6"), {
			cacheComponents: true,
		}).patches;
		expect(pathFilter.test("/app/.next/server/chunks/ssr/node_modules_next_dist_0-amwqbrge23p._.js")).toBe(
			true
		);
		expect(pathFilter.test("/app/.next/server/app/deep/page.js")).toBe(true);
		expect(pathFilter.test("/app/node_modules/next/dist/build/templates/app-page.js")).toBe(false);
	});

	// The regenerated shell needs the event loop to keep request-time data out.
	test("is only applied where the event loop of Cache Components is installed", () => {
		expect(patchPostponedCacheHeader(buildOptions("16.4.6"), { cacheComponents: true }).patches).toHaveLength(
			1
		);
		expect(patchPostponedCacheHeader(buildOptions("16.4.6"), {}).patches).toHaveLength(0);
		expect(patchPostponedCacheHeader(buildOptions("16.1.5"), { cacheComponents: true }).patches).toHaveLength(
			0
		);
		expect(
			patchPostponedCacheHeader(buildOptions("15.5.9"), { experimental: { ppr: true } } as NextConfig).patches
		).toHaveLength(0);
	});
});
