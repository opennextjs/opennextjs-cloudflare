/**
 * Flush the buffered Fizz chunks on `setImmediate` instead of `queueMicrotask`.
 *
 * Since Next.js 16.3, the Node.js stream path of the App Router (`app-render/stream-ops.node`) merges the
 * chunks that React writes with `createNodeBufferedTransformStream`, which flushes them in a microtask.
 * The next transform inserts the server HTML (such as the `noModule` polyfill script) before `</head>`,
 * and it expects `</head>` in the first chunk it gets. Otherwise it inserts the HTML before the chunk.
 *
 * React's Node.js build writes to a `PassThrough`. When the `<head>` is larger than the stream buffer (a
 * large inline `<style>`, for example), React waits for `drain` before it writes the rest of the head.
 * Node.js runs the `process.nextTick` callbacks that let React continue before the microtask queue, so
 * the whole head is written before the flush. workerd runs `process.nextTick` callbacks in the order of
 * the microtask queue, so the flush happens first: the first chunk has no `</head>`, and the response
 * starts with the inserted HTML, before `<!DOCTYPE html>`. The browser then renders the page in quirks
 * mode.
 *
 * `setImmediate` runs after the microtask queue, so React writes the rest of the head before the flush.
 *
 * See https://github.com/opennextjs/opennextjs-cloudflare/issues/1344
 */
import { patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import type { CodePatcher } from "@opennextjs/aws/build/patch/codePatcher.js";
import { getCrossPlatformPathRegex } from "@opennextjs/aws/utils/regex.js";

/**
 * ast-grep rule replacing `queueMicrotask` with `setImmediate` in `createNodeBufferedTransformStream`.
 *
 * The code is matched by its shape, so that the rule applies both to the Next.js source and to the
 * minified copy in the `app-page` runtimes
 * (`new i.Transform({transform(i,s,o){(t.push(i),(r+=i.byteLength)>=e)?a(this):n||(n=!0,queueMicrotask(()=>{n=!1,a(this)})),o()},flush(e){a(this),e()}})`):
 * - `queueMicrotask` is called in the `transform` method of a `Transform`,
 * - the method adds the `byteLength` of the chunk to the buffer size,
 * - and the `Transform` has a `flush` method.
 *
 * Other `Transform`s that call `queueMicrotask` but do not count bytes, such as the one that defers the
 * suffix, are not matched.
 */
export const flushOnSetImmediateRule = `
rule:
  pattern: queueMicrotask($CALLBACK)
  inside:
    kind: method_definition
    stopBy: end
    all:
      - has:
          field: name
          regex: ^transform$
      - has:
          kind: property_identifier
          regex: ^byteLength$
          stopBy: end
    inside:
      kind: object
      has:
        kind: method_definition
        has:
          field: name
          regex: ^flush$
      inside:
        kind: arguments
        inside:
          kind: new_expression
          has:
            field: constructor
            regex: Transform$
fix: setImmediate($CALLBACK)
`;

export const patchNodeBufferedTransform: CodePatcher = {
	name: "patch-node-buffered-transform",
	patches: [
		{
			// Next.js 16.3.0 added `createNodeBufferedTransformStream`.
			versions: ">=16.3.0",
			// The source module in the `next` package, and the `app-page` runtimes that bundle it.
			pathFilter: getCrossPlatformPathRegex(
				String.raw`(/server/stream-utils/node-buffered-transform-stream\.js|/compiled/next-server/app-page(-turbo)?(-experimental)?\.runtime\.prod\.js)$`,
				{ escape: false }
			),
			contentFilter: /queueMicrotask/,
			patchCode: async ({ code }) => patchCode(code, flushOnSetImmediateRule),
		},
	],
};
