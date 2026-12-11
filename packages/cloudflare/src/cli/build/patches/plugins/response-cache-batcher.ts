/**
 * Turn off the cross-request sharing of pending renders in the `ResponseCache` batchers.
 *
 * `ResponseCache` keeps two `Batcher`s (`getBatcher` and `revalidateBatcher` on Next.js 16,
 * `batcher` and `revalidateBatcher` on Next.js 15) for the life of the isolate. `Batcher.batch`
 * hands the pending promise of a key to every caller with the same key, and only removes it in the
 * `finally` of the work started by the first caller.
 *
 * On Workers, that work belongs to the request that started it. When the runtime cancels that
 * request before the render settles, the promise can never settle and the `finally` never runs:
 * every later request for the page joins the dead promise and fails with "This promise was created
 * by a request that has since ended, so it can never settle", until the isolate is recycled.
 *
 * The patch stops `batch` from returning the pending promise, so each request does its own work.
 * The early `resolve` of a stale entry is unchanged, so stale-while-revalidate keeps working.
 *
 * See https://github.com/opennextjs/opennextjs-cloudflare/issues/1550
 */
import { patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import type { CodePatcher } from "@opennextjs/aws/build/patch/codePatcher.js";
import { getCrossPlatformPathRegex } from "@opennextjs/aws/utils/regex.js";

/**
 * ast-grep rule replacing the lookup of the pending promise with `undefined`.
 *
 * The code is matched by its shape, so that the rule applies both to `lib/batcher.js` and to the
 * minified copies that the compiled server runtimes and the webpack server chunks bundle
 * (`let n=this.pending.get(r);if(n)return n;`):
 * - the variable is initialized with `this.pending.get($KEY)`,
 * - it is immediately followed by `if ($PENDING) return $PENDING`,
 * - and it is declared in a method named `batch` (the minifier keeps method names) that also calls
 *   `this.pending.delete($KEY)`.
 *
 * A variable that is already `undefined` is not matched again.
 */
export const skipBatcherPendingJoinRule = `
rule:
  pattern:
    context: let $PENDING = this.pending.get($KEY)
    selector: variable_declarator
  inside:
    kind: lexical_declaration
    precedes:
      pattern: if ($PENDING) return $PENDING;
    inside:
      kind: method_definition
      stopBy: end
      all:
        - has:
            field: name
            regex: ^batch$
        - has:
            pattern: this.pending.delete($KEY)
            stopBy: end
fix: $PENDING = undefined
`;

export const patchResponseCacheBatcher: CodePatcher = {
	name: "patch-response-cache-batcher",
	patches: [
		{
			// `lib/batcher.js` in the `next` package, and the files that bundle it: the compiled server
			// runtimes, and the server chunks of the app when webpack bundles `server/response-cache`.
			pathFilter: getCrossPlatformPathRegex(
				String.raw`(/lib/batcher\.js|/compiled/next-server/[^/]+\.runtime\.prod\.js|/\.next/server/.+\.js)$`,
				{ escape: false }
			),
			contentFilter: /this\.pending\.get\(/,
			patchCode: async ({ code }) => patchCode(code, skipBatcherPendingJoinRule),
		},
	],
};
