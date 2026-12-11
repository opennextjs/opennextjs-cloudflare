import { applyRule, parseCode, patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import { computePatchDiff } from "@opennextjs/aws/build/patch/testUtils.js";
import { describe, expect, test } from "vitest";

import { skipBatcherPendingJoinRule } from "./response-cache-batcher.js";

// Excerpt of `next/dist/lib/batcher.js` (Next.js 16.5.0).
const source = `class Batcher {
    async batch(key, fn) {
        const cacheKey = this.cacheKeyFn ? await this.cacheKeyFn(key) : key;
        if (cacheKey === null) {
            return fn({
                resolve: (value)=>Promise.resolve(value),
                key
            });
        }
        const pending = this.pending.get(cacheKey);
        if (pending) return pending;
        const { promise, resolve, reject } = (0, _promisewithresolvers.createPromiseWithResolvers)();
        this.pending.set(cacheKey, promise);
        this.schedulerFn(async ()=>{
            try {
                const result = await fn({
                    resolve,
                    key
                });
                resolve(result);
            } catch (err) {
                reject(err);
            } finally{
                this.pending.delete(cacheKey);
            }
        });
        return promise;
    }
}`;

// The same code, minified in `next/dist/compiled/next-server/app-page.runtime.prod.js` (Next.js 16.5.0).
const minified16 = `class rj{constructor(e,t=e=>e()){this.cacheKeyFn=e,this.schedulerFn=t,this.pending=new Map}static create(e){return new rj(null==e?void 0:e.cacheKeyFn,null==e?void 0:e.schedulerFn)}async batch(e,t){let r=this.cacheKeyFn?await this.cacheKeyFn(e):e;if(null===r)return t({resolve:e=>Promise.resolve(e),key:e});let n=this.pending.get(r);if(n)return n;let{promise:a,resolve:i,reject:s}=(0,D.b)();return this.pending.set(r,a),this.schedulerFn(async()=>{try{let r=await t({resolve:i,key:e});i(r)}catch(e){s(e)}finally{this.pending.delete(r)}}),a}}`;

// The same code, minified in `next/dist/compiled/next-server/pages.runtime.prod.js` (Next.js 15.5.29).
const minified15 = `class eN{constructor(e,t=e=>e()){this.cacheKeyFn=e,this.schedulerFn=t,this.pending=new Map}static create(e){return new eN(null==e?void 0:e.cacheKeyFn,null==e?void 0:e.schedulerFn)}async batch(e,t){let r=this.cacheKeyFn?await this.cacheKeyFn(e):e;if(null===r)return t(r,Promise.resolve);let n=this.pending.get(r);if(n)return n;let{promise:i,resolve:a,reject:o}=new ek;return this.pending.set(r,i),this.schedulerFn(async()=>{try{let e=await t(r,a);a(e)}catch(e){o(e)}finally{this.pending.delete(r)}}),i}}`;

// The same code, bundled by webpack in a server chunk of the app (`.next/server/chunks/*.js`, Next.js 16.5.0).
const webpackChunk = `class e{constructor(a,b=a=>a()){this.cacheKeyFn=a,this.schedulerFn=b,this.pending=new Map}static create(a){return new e(null==a?void 0:a.cacheKeyFn,null==a?void 0:a.schedulerFn)}async batch(a,b){let c=this.cacheKeyFn?await this.cacheKeyFn(a):a;if(null===c)return b({resolve:a=>Promise.resolve(a),key:a});let e=this.pending.get(c);if(e)return e;let{promise:f,resolve:g,reject:h}=(0,d.createPromiseWithResolvers)();return this.pending.set(c,f),this.schedulerFn(async()=>{try{let c=await b({resolve:g,key:a});g(c)}catch(a){h(a)}finally{this.pending.delete(c)}}),f}}`;

describe("skipBatcherPendingJoinRule", () => {
	test("do not join the pending promise in the Next.js source", () => {
		expect(computePatchDiff("batcher.js", source, skipBatcherPendingJoinRule)).toMatchInlineSnapshot(`
			"Index: batcher.js
			===================================================================
			--- batcher.js
			+++ batcher.js
			@@ -6,9 +6,9 @@
			                 resolve: (value)=>Promise.resolve(value),
			                 key
			             });
			         }
			-        const pending = this.pending.get(cacheKey);
			+        const pending = undefined;
			         if (pending) return pending;
			         const { promise, resolve, reject } = (0, _promisewithresolvers.createPromiseWithResolvers)();
			         this.pending.set(cacheKey, promise);
			         this.schedulerFn(async ()=>{
			"
		`);
	});

	test("do not join the pending promise in a minified Next.js 16 runtime", () => {
		expect(computePatchDiff("app-page.runtime.prod.js", minified16, skipBatcherPendingJoinRule))
			.toMatchInlineSnapshot(`
			"Index: app-page.runtime.prod.js
			===================================================================
			--- app-page.runtime.prod.js
			+++ app-page.runtime.prod.js
			@@ -1,1 +1,1 @@
			-class rj{constructor(e,t=e=>e()){this.cacheKeyFn=e,this.schedulerFn=t,this.pending=new Map}static create(e){return new rj(null==e?void 0:e.cacheKeyFn,null==e?void 0:e.schedulerFn)}async batch(e,t){let r=this.cacheKeyFn?await this.cacheKeyFn(e):e;if(null===r)return t({resolve:e=>Promise.resolve(e),key:e});let n=this.pending.get(r);if(n)return n;let{promise:a,resolve:i,reject:s}=(0,D.b)();return this.pending.set(r,a),this.schedulerFn(async()=>{try{let r=await t({resolve:i,key:e});i(r)}catch(e){s(e)}finally{this.pending.delete(r)}}),a}}
			\\ No newline at end of file
			+class rj{constructor(e,t=e=>e()){this.cacheKeyFn=e,this.schedulerFn=t,this.pending=new Map}static create(e){return new rj(null==e?void 0:e.cacheKeyFn,null==e?void 0:e.schedulerFn)}async batch(e,t){let r=this.cacheKeyFn?await this.cacheKeyFn(e):e;if(null===r)return t({resolve:e=>Promise.resolve(e),key:e});let n = undefined;if(n)return n;let{promise:a,resolve:i,reject:s}=(0,D.b)();return this.pending.set(r,a),this.schedulerFn(async()=>{try{let r=await t({resolve:i,key:e});i(r)}catch(e){s(e)}finally{this.pending.delete(r)}}),a}}
			\\ No newline at end of file
			"
		`);
	});

	test("do not join the pending promise in a minified Next.js 15 runtime", () => {
		const patched = patchCode(minified15, skipBatcherPendingJoinRule);
		expect(patched).toContain("let n = undefined;if(n)return n;");
		expect(patched).not.toContain("this.pending.get(");
	});

	test("do not join the pending promise in a webpack server chunk", () => {
		const patched = patchCode(webpackChunk, skipBatcherPendingJoinRule);
		expect(patched).toContain("let e = undefined;if(e)return e;");
		expect(patched).not.toContain("this.pending.get(");
	});

	test("do not match a `batch` method that does not delete the pending entry", () => {
		const code = source.replace("this.pending.delete(cacheKey);", "this.done(cacheKey);");
		expect(applyRule(skipBatcherPendingJoinRule, parseCode(code)).edits).toHaveLength(0);
	});

	test("do not match a lookup outside of a `batch` method", () => {
		const code = source.replace("async batch(", "async get(");
		expect(applyRule(skipBatcherPendingJoinRule, parseCode(code)).edits).toHaveLength(0);
	});

	test("do not match a lookup that is not returned right away", () => {
		const code = source.replace("if (pending) return pending;", "if (pending) return pending.then(clone);");
		expect(applyRule(skipBatcherPendingJoinRule, parseCode(code)).edits).toHaveLength(0);
	});

	test("do not match the patched code again", () => {
		for (const code of [source, minified16, minified15, webpackChunk]) {
			const patched = patchCode(code, skipBatcherPendingJoinRule);
			expect(applyRule(skipBatcherPendingJoinRule, parseCode(patched)).edits).toHaveLength(0);
		}
	});
});
