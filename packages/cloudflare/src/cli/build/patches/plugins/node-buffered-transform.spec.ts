import { applyRule, parseCode, patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import { computePatchDiff } from "@opennextjs/aws/build/patch/testUtils.js";
import { describe, expect, test } from "vitest";

import { flushOnSetImmediateRule } from "./node-buffered-transform.js";

// Excerpt of `next/dist/server/stream-utils/node-buffered-transform-stream.js` (Next.js 16.5.0).
const source = `function createNodeBufferedTransformStream(maxBufferByteLength = Infinity) {
    let bufferedChunks = [];
    let bufferByteLength = 0;
    let flushScheduled = false;
    return new _nodestream.Transform({
        transform (chunk, _encoding, callback) {
            bufferedChunks.push(chunk);
            bufferByteLength += chunk.byteLength;
            if (bufferByteLength >= maxBufferByteLength) {
                flushBuffered(this);
            } else if (!flushScheduled) {
                flushScheduled = true;
                queueMicrotask(()=>{
                    flushScheduled = false;
                    flushBuffered(this);
                });
            }
            callback();
        },
        flush (callback) {
            flushBuffered(this);
            callback();
        }
    });
}`;

// The same code, minified in \`next/dist/compiled/next-server/app-page.runtime.prod.js\` (Next.js 16.5.0).
const minified = `return new i.Transform({transform(i,s,o){(t.push(i),(r+=i.byteLength)>=e)?a(this):n||(n=!0,queueMicrotask(()=>{n=!1,a(this)})),o()},flush(e){a(this),e()}})`;

// The \`Transform\` that defers the suffix in the same runtime. It must not be patched.
const deferredSuffix = `r=(e=!1,t=Buffer.from(p),new i.Transform({transform(r,n,a){this.push(r),e||(e=!0,queueMicrotask(()=>{this.push(t)})),a()},flush(r){e||this.push(t),r()}}))`;

describe("flushOnSetImmediateRule", () => {
	test("flush on setImmediate in the Next.js source", () => {
		expect(computePatchDiff("node-buffered-transform-stream.js", source, flushOnSetImmediateRule))
			.toMatchInlineSnapshot(`
			"Index: node-buffered-transform-stream.js
			===================================================================
			--- node-buffered-transform-stream.js
			+++ node-buffered-transform-stream.js
			@@ -9,9 +9,9 @@
			             if (bufferByteLength >= maxBufferByteLength) {
			                 flushBuffered(this);
			             } else if (!flushScheduled) {
			                 flushScheduled = true;
			-                queueMicrotask(()=>{
			+                setImmediate(()=>{
			                     flushScheduled = false;
			                     flushBuffered(this);
			                 });
			             }
			"
		`);
	});

	test("flush on setImmediate in the minified app-page runtime", () => {
		expect(patchCode(minified, flushOnSetImmediateRule)).toContain(
			"n||(n=!0,setImmediate(()=>{n=!1,a(this)}))"
		);
	});

	test("do not patch a Transform that does not count bytes", () => {
		expect(applyRule(flushOnSetImmediateRule, parseCode(deferredSuffix)).edits).toHaveLength(0);
	});

	test("do not match the patched code again", () => {
		for (const code of [source, minified]) {
			const patched = patchCode(code, flushOnSetImmediateRule);
			expect(applyRule(flushOnSetImmediateRule, parseCode(patched)).edits).toHaveLength(0);
		}
	});
});
