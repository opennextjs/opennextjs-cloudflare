import { applyRule, parseCode, patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import { computePatchDiff } from "@opennextjs/aws/build/patch/testUtils.js";
import { describe, expect, test } from "vitest";

import { skipCrossRequestDedupeRule } from "./use-cache-dedupe.js";

// Excerpt of `next/dist/server/use-cache/use-cache-wrapper.js` (Next.js 16.4.5).
const source = `async function cache(kind, id, boundArgsLength, originalFn, args) {
        const skipCrossRequestDedupe = isPrivate && !process.env.__NEXT_DEV_SERVER || workStore.isDraftMode;
        try {
            while(stream === undefined){
                const crossRequestPendingCacheInvocation = skipCrossRequestDedupe ? undefined : crossRequestPendingCacheInvocations.get(cacheHandlerKey);
                if (crossRequestPendingCacheInvocation) {
                    const cacheSignal = (0, _workunitasyncstorageexternal.getCacheSignal)(workUnitStore);
                    cacheSignal == null ? void 0 : cacheSignal.beginRead();
                    debug == null ? void 0 : debug(logPrefix, 'joining pending cross-request invocation', cacheHandlerKey);
                    const sharedCacheResult = await crossRequestPendingCacheInvocation;
                }
                // No pending cross-request invocation — become the leader.
                if (!skipCrossRequestDedupe) {
                    debug == null ? void 0 : debug(logPrefix, 'registering as cross-request invocation leader', cacheHandlerKey);
                    resolvableSharedCacheResult.registerIn(crossRequestPendingCacheInvocations, cacheHandlerKey);
                }
            }
        } finally {
            cacheSignal == null ? void 0 : cacheSignal.endRead();
        }
}`;

// The same code, minified in a server chunk by Turbopack and webpack (Next.js 16.4.5).
const minified = `async function n(a,b,c,d,e){q.registerIn(r,az,s);let f=Z&&!0||ab.isDraftMode;try{for(;void 0===Y;){let t,u,g=f?void 0:J.get(aD);if(g){let v=(0,h.getCacheSignal)(ac);null==v||v.beginRead(),null==L||L($,"joining pending cross-request invocation",aD);let w=await g}f||(null==L||L($,"registering as cross-request invocation leader",aD),q.registerIn(J,aD))}}finally{null==x||x.endRead()}}`;

describe("skipCrossRequestDedupeRule", () => {
	test("skip the cross-request dedupe in the Next.js source", () => {
		expect(computePatchDiff("use-cache-wrapper.js", source, skipCrossRequestDedupeRule))
			.toMatchInlineSnapshot(`
			"Index: use-cache-wrapper.js
			===================================================================
			--- use-cache-wrapper.js
			+++ use-cache-wrapper.js
			@@ -1,6 +1,6 @@
			 async function cache(kind, id, boundArgsLength, originalFn, args) {
			-        const skipCrossRequestDedupe = isPrivate && !process.env.__NEXT_DEV_SERVER || workStore.isDraftMode;
			+        const skipCrossRequestDedupe = true;
			         try {
			             while(stream === undefined){
			                 const crossRequestPendingCacheInvocation = skipCrossRequestDedupe ? undefined : crossRequestPendingCacheInvocations.get(cacheHandlerKey);
			                 if (crossRequestPendingCacheInvocation) {
			"
		`);
	});

	test("skip the cross-request dedupe in a minified server chunk", () => {
		expect(computePatchDiff("chunk.js", minified, skipCrossRequestDedupeRule)).toMatchInlineSnapshot(`
			"Index: chunk.js
			===================================================================
			--- chunk.js
			+++ chunk.js
			@@ -1,1 +1,1 @@
			-async function n(a,b,c,d,e){q.registerIn(r,az,s);let f=Z&&!0||ab.isDraftMode;try{for(;void 0===Y;){let t,u,g=f?void 0:J.get(aD);if(g){let v=(0,h.getCacheSignal)(ac);null==v||v.beginRead(),null==L||L($,"joining pending cross-request invocation",aD);let w=await g}f||(null==L||L($,"registering as cross-request invocation leader",aD),q.registerIn(J,aD))}}finally{null==x||x.endRead()}}
			\\ No newline at end of file
			+async function n(a,b,c,d,e){q.registerIn(r,az,s);let f = true;try{for(;void 0===Y;){let t,u,g=f?void 0:J.get(aD);if(g){let v=(0,h.getCacheSignal)(ac);null==v||v.beginRead(),null==L||L($,"joining pending cross-request invocation",aD);let w=await g}f||(null==L||L($,"registering as cross-request invocation leader",aD),q.registerIn(J,aD))}}finally{null==x||x.endRead()}}
			\\ No newline at end of file
			"
		`);
	});

	test("skip the cross-request dedupe on Next.js 16.3.0, which has no draft mode check", () => {
		const next163Source = source.replace(" || workStore.isDraftMode;", ";");
		expect(patchCode(next163Source, skipCrossRequestDedupeRule)).toContain(
			"const skipCrossRequestDedupe = true;"
		);
	});

	test("only patch the variable that gates the pending invocation lookup", () => {
		const code = source.replace(
			"const skipCrossRequestDedupe",
			"const isPrivateCache = isPrivate;\n        const skipCrossRequestDedupe"
		);
		const patched = patchCode(code, skipCrossRequestDedupeRule);
		expect(patched).toContain("const isPrivateCache = isPrivate;");
		expect(patched).toContain("const skipCrossRequestDedupe = true;");
	});

	test("do not match the patched code again", () => {
		for (const code of [source, minified]) {
			const patched = patchCode(code, skipCrossRequestDedupeRule);
			expect(applyRule(skipCrossRequestDedupeRule, parseCode(patched)).matches).toHaveLength(0);
		}
	});
});
