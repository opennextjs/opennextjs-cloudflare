// Emit `x-nextjs-cache` on postponed Cache Components documents so OpenNext's queue detects STALE/REVALIDATED.
// Gated on `needsEventLoop` so background shell regeneration cannot leak request-time data.
import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import { patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import type { CodePatcher } from "@opennextjs/aws/build/patch/codePatcher.js";
import type { NextConfig } from "@opennextjs/aws/types/next-types.js";
import { getCrossPlatformPathRegex } from "@opennextjs/aws/utils/regex.js";

import { needsEventLoop } from "./cache-components.js";

const constraints = `
constraints:
  CACHE_HEADER:
    regex: ^["']x-nextjs-cache["']$
  PRERENDER_HEADER:
    regex: (\\.NEXT_IS_PRERENDER_HEADER|\\["NEXT_IS_PRERENDER_HEADER"\\]|\\['NEXT_IS_PRERENDER_HEADER'\\])$
`;

// Minified: `a&&!b&&(!c||d)&&(e||f.setHeader("x-nextjs-cache",v),f.setHeader(g.NEXT_IS_PRERENDER_HEADER,"1"))`
export const minifiedRule = `
rule:
  pattern: $SSG && !$DYNAMIC && (!$POSTPONED || $PREFETCH) && ($MINIMAL || $RES.setHeader($CACHE_HEADER, $VALUE), $RES.setHeader($PRERENDER_HEADER, $ONE))
${constraints}
fix: "$SSG && !$DYNAMIC && ((!$POSTPONED || $PREFETCH) ? ($MINIMAL || $RES.setHeader($CACHE_HEADER, $VALUE), $RES.setHeader($PRERENDER_HEADER, $ONE)) : $MINIMAL || $RES.setHeader($CACHE_HEADER, $VALUE))"
`;

// Not minified: the `if` statement of the handler, as in `next/dist/build/templates/app-page.js`.
// It has comments, which patterns cannot skip, so it is matched by its parts.
// The new branch runs when the guard fails only because the response has a postponed state.
export const rule = `
rule:
  kind: if_statement
  not:
    has:
      field: alternative
      kind: else_clause
  all:
    - has:
        field: condition
        kind: parenthesized_expression
        has:
          kind: binary_expression
          all:
            - has:
                field: left
                kind: binary_expression
                all:
                  - has: { field: left, pattern: $SSG }
                  - has: { field: operator, regex: ^&&$ }
                  - has: { field: right, pattern: "!$DYNAMIC" }
            - has: { field: operator, regex: ^&&$ }
            - has:
                field: right
                pattern: (!$POSTPONED || $PREFETCH)
    - has:
        field: consequence
        all:
          - has:
              kind: if_statement
              all:
                - has: { field: condition, pattern: (!$MINIMAL) }
                - has:
                    field: consequence
                    has:
                      kind: expression_statement
                      pattern: $RES.setHeader($CACHE_HEADER, $VALUE);
          - has:
              kind: expression_statement
              pattern: $RES.setHeader($PRERENDER_HEADER, $ONE);
${constraints}
fix: |-
  if ($SSG && !$DYNAMIC && (!$POSTPONED || $PREFETCH)) {
    if (!$MINIMAL) {
      $RES.setHeader($CACHE_HEADER, $VALUE);
    }
    $RES.setHeader($PRERENDER_HEADER, $ONE);
  } else if ($SSG && !$DYNAMIC && !$MINIMAL) {
    $RES.setHeader($CACHE_HEADER, $VALUE);
  }
`;

export function patchPostponedCacheHeader(buildOptions: BuildOptions, nextConfig: NextConfig): CodePatcher {
	return {
		name: "patch-postponed-cache-header",
		patches: needsEventLoop(buildOptions, nextConfig)
			? [
					{
						versions: ">=16.2.0",
						pathFilter: getCrossPlatformPathRegex(String.raw`/\.next/server/(chunks|app)/.+\.js$`, {
							escape: false,
						}),
						contentFilter: /NEXT_IS_PRERENDER_HEADER/,
						patchCode: async ({ code }) => patchCode(patchCode(code, minifiedRule), rule),
					},
				]
			: [],
	};
}
