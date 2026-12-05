import { deflateSync, inflateSync } from "node:zlib";

import { applyRule, parseCode, patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import { describe, expect, test } from "vitest";

import { rule, WORKERD_MAX_OUTPUT_LENGTH } from "./resume-data-cache.js";

// next/dist/server/resume-data-cache/resume-data-cache.js, Next.js 16.2.12 (shortened)
const server162 = `
function createRenderResumeDataCache(resumeDataCacheOrPersistedCache, maxPostponedStateSizeBytes) {
    const { inflateSync } = require('node:zlib');
    // Default is 500MB (5x the default 100MB compressed limit).
    const maxDecompressedSize = maxPostponedStateSizeBytes ? maxPostponedStateSizeBytes * 5 : 500 * 1024 * 1024;
    let json;
    try {
        json = JSON.parse(inflateSync(Buffer.from(resumeDataCacheOrPersistedCache, 'base64'), {
            maxOutputLength: maxDecompressedSize
        }).toString('utf-8'));
    } catch (err) {
        if (err instanceof RangeError && err.code === 'ERR_BUFFER_TOO_LARGE') {
            throw Object.defineProperty(new Error(\`Decompressed resume data cache exceeded \${maxDecompressedSize} byte limit\`), "__NEXT_ERROR_CODE", {
                value: "E976",
                enumerable: false,
                configurable: true
            });
        }
        throw err;
    }
    return json;
}`;

// next/dist/server/resume-data-cache/resume-data-cache.js, Next.js 16.5.0 (shortened)
const server165 = `
function createRenderResumeDataCache(resumeDataCacheOrPersistedCache, maxPostponedStateSizeBytes, disableResumeDataCacheCompression = false) {
    let serializedResumeDataCache = resumeDataCacheOrPersistedCache;
    if (!disableResumeDataCacheCompression) {
        const { inflateSync } = require('node:zlib');
        const maxDecompressedSize = maxPostponedStateSizeBytes ? maxPostponedStateSizeBytes * 5 : 500 * 1024 * 1024;
        try {
            serializedResumeDataCache = inflateSync(Buffer.from(serializedResumeDataCache, 'base64'), {
                maxOutputLength: maxDecompressedSize
            }).toString('utf-8');
        } catch (err) {
            if (err instanceof RangeError && err.code === 'ERR_BUFFER_TOO_LARGE') {
                throw new Error(\`Decompressed resume data cache exceeded \${maxDecompressedSize} byte limit\`);
            }
            throw err;
        }
    }
    return JSON.parse(serializedResumeDataCache);
}`;

// next/dist/compiled/next-server/app-page-turbo.runtime.prod.js, Next.js 16.2.12 (one function)
const runtime162 = `function createRenderResumeDataCache(e,t){{let r;if("string"!=typeof e)return e;let{inflateSync:n}=require("node:zlib"),i=t?5*t:524288e3;try{r=JSON.parse(n(Buffer.from(e,"base64"),{maxOutputLength:i}).toString("utf-8"))}catch(e){if(e instanceof RangeError&&"ERR_BUFFER_TOO_LARGE"===e.code)throw Object.defineProperty(Error(\`Decompressed resume data cache exceeded \${i} byte limit\`),"__NEXT_ERROR_CODE",{value:"E976",enumerable:!1,configurable:!0});throw e}return r}}`;

// next/dist/compiled/next-server/app-page-turbo.runtime.prod.js, Next.js 16.5.0 (one function)
const runtime165 = `function createRenderResumeDataCache(e,t,r=!1){{if("string"!=typeof e)return e;let n=e;if(!r){let{inflateSync:e}=require("node:zlib"),r=t?5*t:524288e3;try{n=e(Buffer.from(n,"base64"),{maxOutputLength:r}).toString("utf-8")}catch(e){if(e instanceof RangeError&&"ERR_BUFFER_TOO_LARGE"===e.code)throw Error(\`Decompressed resume data cache exceeded \${r} byte limit\`);throw e}}return JSON.parse(n)}}`;

const fixtures = { server162, server165, runtime162, runtime165 };

/** `inflateSync` with the range check of workerd's `node:zlib`. */
function workerdInflateSync(buffer: Buffer, options: { maxOutputLength?: number } = {}) {
	const { maxOutputLength } = options;
	if (maxOutputLength !== undefined && (maxOutputLength < 1 || maxOutputLength > WORKERD_MAX_OUTPUT_LENGTH)) {
		throw Object.assign(
			new RangeError(
				`The value of "options.maxOutputLength" is out of range. It must be >= 1 and <= ${WORKERD_MAX_OUTPUT_LENGTH}. Received ${maxOutputLength}`
			),
			{ code: "ERR_OUT_OF_RANGE" }
		);
	}
	return inflateSync(buffer, options);
}

function load(code: string) {
	const create = new Function("require", `${code}\nreturn createRenderResumeDataCache;`);
	return create((id: string) => {
		if (id !== "node:zlib") throw new Error(`unexpected require(${id})`);
		return { inflateSync: workerdInflateSync };
	}) as (state: string, maxPostponedStateSizeBytes?: number) => unknown;
}

const cache = { store: { cache: { "a:b": "c" }, fetch: {} } };
const state = deflateSync(Buffer.from(JSON.stringify(cache))).toString("base64");

describe("patchResumeDataCache", () => {
	test.each(Object.entries(fixtures))("%s: workerd rejects the limit of Next.js", (_, code) => {
		expect(() => load(code)(state)).toThrow(
			`It must be >= 1 and <= ${WORKERD_MAX_OUTPUT_LENGTH}. Received 524288000`
		);
	});

	test.each(Object.entries(fixtures))("%s: the patched code reads the resume data cache", (_, code) => {
		const patched = patchCode(code, rule);
		expect(load(patched)(state)).toEqual(cache);
		expect(load(patched)(state, 1024)).toEqual(cache);
	});

	test.each(Object.entries(fixtures))("%s: caps the limit and keeps a lower one", (_, code) => {
		const patched = patchCode(code, rule);
		expect(applyRule(rule, parseCode(code)).edits).toHaveLength(1);
		expect(patched).toMatch(
			new RegExp(String.raw`maxOutputLength: Math\.min\(\w+, ${WORKERD_MAX_OUTPUT_LENGTH}\)`)
		);
		// The patch does not match its own output.
		expect(applyRule(rule, parseCode(patched)).edits).toHaveLength(0);
	});

	test("still throws when the data is larger than the limit", () => {
		const big = deflateSync(Buffer.from(JSON.stringify({ data: "x".repeat(4096) }))).toString("base64");
		expect(() => load(patchCode(server165, rule))(big, 100)).toThrow(
			"Decompressed resume data cache exceeded 500 byte limit"
		);
	});

	test("leaves other uses of maxOutputLength alone", () => {
		const code = `
			const options = { maxOutputLength: limit };
			inflateSync(input, { maxOutputLength: limit });
			brotliDecompressSync(Buffer.from(data), { maxOutputLength: limit });
		`;
		expect(applyRule(rule, parseCode(code)).edits).toHaveLength(1);
		expect(patchCode(code, rule)).toContain(
			`brotliDecompressSync(Buffer.from(data), { maxOutputLength: Math.min(limit, ${WORKERD_MAX_OUTPUT_LENGTH}) })`
		);
	});
});
