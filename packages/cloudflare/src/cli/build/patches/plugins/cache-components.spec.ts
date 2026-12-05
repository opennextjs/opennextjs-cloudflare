import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import type { NextConfig } from "@opennextjs/aws/types/next-types.js";
import { describe, expect, test } from "vitest";

import {
	checkTimerGroups,
	hasMicrotaskCheckpoint,
	hasWeakRef,
	isCacheComponentsEnabled,
	needsEventLoop,
	usesMessagePortScheduler,
} from "./cache-components.js";

function buildOptsFor(nextVersion: string): BuildOptions {
	return { nextVersion, outputDir: "/output" } as BuildOptions;
}

describe("isCacheComponentsEnabled", () => {
	test.each([
		["15.4", { experimental: { dynamicIO: true } }, true],
		["15.4", { experimental: { dynamicIO: false } }, false],
		["15.5", { experimental: { cacheComponents: true } }, true],
		["15.5", { experimental: { cacheComponents: false } }, false],
		["16.4", { cacheComponents: true, experimental: { cacheComponents: true } }, true],
		["16.4", { cacheComponents: false, experimental: {} }, false],
	] as const)("reads the Next.js %s config %j: %s", (_, nextConfig, expected) => {
		expect(isCacheComponentsEnabled(nextConfig as NextConfig)).toBe(expected);
	});
});

describe("hasMicrotaskCheckpoint", () => {
	test.each([
		[{ compatibility_date: "2026-03-03" }, true],
		[{ compatibility_date: "2026-08-01", compatibility_flags: ["nodejs_compat"] }, true],
		[{ compatibility_date: "2026-03-02" }, false],
		[{ compatibility_date: "2025-12-01", compatibility_flags: ["nodejs_compat"] }, false],
		[{}, false],
		[
			{
				compatibility_date: "2025-12-01",
				compatibility_flags: ["unhandled_rejection_after_microtask_checkpoint"],
			},
			true,
		],
		[
			{
				compatibility_date: "2026-08-01",
				compatibility_flags: ["no_unhandled_rejection_after_microtask_checkpoint"],
			},
			false,
		],
	])("%j -> %s", (wranglerConfig, expected) => {
		expect(hasMicrotaskCheckpoint(wranglerConfig)).toBe(expected);
	});
});

describe("hasWeakRef", () => {
	test.each([
		[{ compatibility_date: "2025-05-05" }, true],
		[{ compatibility_date: "2026-08-01", compatibility_flags: ["nodejs_compat"] }, true],
		[{ compatibility_date: "2025-05-04" }, false],
		[{}, false],
		[{ compatibility_date: "2025-01-01", compatibility_flags: ["enable_weak_ref"] }, true],
		[{ compatibility_date: "2026-08-01", compatibility_flags: ["disable_weak_ref"] }, false],
	])("%j -> %s", (wranglerConfig, expected) => {
		expect(hasWeakRef(wranglerConfig)).toBe(expected);
	});
});

describe("needsEventLoop", () => {
	test.each([
		[{ cacheComponents: true }, "16.2.0", true],
		[{ cacheComponents: true }, "16.4.0", true],
		[{ cacheComponents: true }, "16.6.0-canary.3", true],
		[{ cacheComponents: true }, "16.1.6", false],
		[{ experimental: { cacheComponents: true } }, "15.5.28", false],
		[{ experimental: { ppr: true } }, "16.4.0", false],
		[{}, "16.4.0", false],
	] as const)("for %j on Next.js %s: %s", (nextConfig, nextVersion, expected) => {
		expect(needsEventLoop(buildOptsFor(nextVersion), nextConfig as NextConfig)).toBe(expected);
	});
});

describe("usesMessagePortScheduler", () => {
	test.each([
		[{ experimental: { sequentialTaskScheduling: "unstable_message-port" } }, true],
		[{ experimental: { sequentialTaskScheduling: "unstable_timer" } }, false],
		[{ experimental: { sequentialTaskScheduling: "unstable_immediate" } }, false],
		[{ experimental: {} }, false],
		[{}, false],
	] as const)("for %j: %s", (nextConfig, expected) => {
		expect(usesMessagePortScheduler(nextConfig as NextConfig)).toBe(expected);
	});
});

describe("checkTimerGroups", () => {
	// next/dist/server/app-render/app-render-scheduling.js (16.5.0), as the server bundle has it.
	const timerGroup = `const timer = setTimeout(isFirstCallback ? runFirstCallback : runSubsequentCallback, delayMs, callback);
if ("_idleStart" in timer && typeof timer._idleStart === "number") {
  if (firstTimerIdleStart === null) firstTimerIdleStart = timer._idleStart;
  else timer._idleStart = firstTimerIdleStart;
}`;

	test("accepts a server that groups its timers with `_idleStart`", () => {
		expect(() => checkTimerGroups(timerGroup, "16.5.0")).not.toThrow();
	});

	test("fails the build when the server no longer does", () => {
		expect(() => checkTimerGroups("const timer = setTimeout(callback, 0);", "17.0.0")).toThrow(
			/Next.js 17.0.0 no longer groups the timers of a render stage with `_idleStart`/
		);
		expect(() => checkTimerGroups('console.log("_idleStart");', "17.0.0")).toThrow(
			/Next.js 17.0.0 no longer groups the timers of a render stage with `_idleStart`/
		);
	});
});
