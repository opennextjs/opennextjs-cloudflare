/**
 * Turn off the cross-request deduplication of `"use cache"` invocations.
 *
 * Since Next.js 16.3, `use-cache-wrapper` keeps a module-scope map of the pending cache invocations
 * (`crossRequestPendingCacheInvocations`). A request that misses the cache while another request is
 * filling the same entry joins that fill and awaits its completion, including the cache write.
 *
 * On Workers, the fill and its cache write are I/O that belongs to the request that started them.
 * Once that request has ended, its pending I/O can never settle, and every request that joined the
 * fill waits forever: the runtime cancels it with "the Worker's code had hung", or the response only
 * contains the Suspense fallback.
 *
 * The patch sets `skipCrossRequestDedupe` to `true`, as Next.js already does for private caches and
 * draft mode, so each request fills the entry itself. Deduplication within a request is unchanged.
 *
 * See https://github.com/opennextjs/opennextjs-cloudflare/issues/1464
 */
import { patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import type { CodePatcher } from "@opennextjs/aws/build/patch/codePatcher.js";
import { getCrossPlatformPathRegex } from "@opennextjs/aws/utils/regex.js";

/**
 * ast-grep rule setting `skipCrossRequestDedupe` to `true`.
 *
 * The code is matched by its shape, so that the rule applies both to the Next.js source and to the
 * minified copy that webpack and Turbopack bundle in the server chunks (`let f=Z&&!0||ab.isDraftMode`):
 * - the variable is declared just before a `try` statement,
 * - the `try` statement uses it to skip the lookup of the pending invocation
 *   (`skipCrossRequestDedupe ? undefined : crossRequestPendingCacheInvocations.get(cacheHandlerKey)`),
 * - and logs `joining pending cross-request invocation`, a string the minifier keeps.
 *
 * A variable that is already `true` is not matched again.
 */
export const skipCrossRequestDedupeRule = `
rule:
  pattern:
    context: let $SKIP = $VALUE
    selector: variable_declarator
  not:
    has:
      field: value
      kind: "true"
  inside:
    kind: lexical_declaration
    precedes:
      kind: try_statement
      stopBy: end
      all:
        - has:
            pattern: "$SKIP ? $_ : $PENDING.get($KEY)"
            stopBy: end
        - has:
            kind: string_fragment
            regex: ^joining pending cross-request invocation$
            stopBy: end
fix: $SKIP = true
`;

export const patchUseCacheCrossRequestDedupe: CodePatcher = {
	name: "patch-use-cache-cross-request-dedupe",
	patches: [
		{
			// Next.js 16.3.0 added the cross-request deduplication.
			versions: ">=16.3.0",
			// `use-cache-wrapper.js` in the `next` package, and the server chunks of the app that bundle it.
			pathFilter: getCrossPlatformPathRegex(
				String.raw`(/server/use-cache/use-cache-wrapper\.js|/\.next/server/.+\.js)$`,
				{ escape: false }
			),
			contentFilter: /joining pending cross-request invocation/,
			patchCode: async ({ code }) => patchCode(code, skipCrossRequestDedupeRule),
		},
	],
};
