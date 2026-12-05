import { type BuildOptions, compareSemver } from "@opennextjs/aws/build/helper.js";
import type { NextConfig } from "@opennextjs/aws/types/next-types.js";

type CacheComponentsNextConfig = NextConfig & {
	cacheComponents?: boolean;
	experimental?: {
		cacheComponents?: boolean;
		dynamicIO?: boolean;
		sequentialTaskScheduling?: string;
	};
};

const microtaskCheckpointFlag = "unhandled_rejection_after_microtask_checkpoint";
const microtaskCheckpointDate = "2026-03-03";
const weakRefDate = "2025-05-05";

export function isCacheComponentsEnabled(nextConfig: NextConfig): boolean {
	const config: CacheComponentsNextConfig = nextConfig;
	return Boolean(
		config.cacheComponents ?? config.experimental?.cacheComponents ?? config.experimental?.dynamicIO
	);
}

export function needsEventLoop(buildOpts: BuildOptions, nextConfig: NextConfig): boolean {
	return isCacheComponentsEnabled(nextConfig) && !compareSemver(buildOpts.nextVersion, "<", "16.2.0");
}

export function hasMicrotaskCheckpoint(wranglerConfig: {
	compatibility_date?: string | undefined;
	compatibility_flags?: string[] | undefined;
}): boolean {
	const flags = wranglerConfig.compatibility_flags ?? [];
	if (flags.includes(`no_${microtaskCheckpointFlag}`)) {
		return false;
	}
	return (
		flags.includes(microtaskCheckpointFlag) ||
		(wranglerConfig.compatibility_date ?? "") >= microtaskCheckpointDate
	);
}

export const microtaskCheckpointError = `Cache Components needs workerd to report when the microtask queue is empty. Without it, request-time data can be stored in the cache and served to other users. Set \`compatibility_date\` to ${microtaskCheckpointDate} or later, or add the \`${microtaskCheckpointFlag}\` compatibility flag, in your wrangler config.`;

export function hasWeakRef(wranglerConfig: {
	compatibility_date?: string | undefined;
	compatibility_flags?: string[] | undefined;
}): boolean {
	const flags = wranglerConfig.compatibility_flags ?? [];
	if (flags.includes("disable_weak_ref")) {
		return false;
	}
	return flags.includes("enable_weak_ref") || (wranglerConfig.compatibility_date ?? "") >= weakRefDate;
}

export const weakRefError = `Cache Components needs \`WeakRef\`, which is on by default from the compatibility date ${weakRefDate}. Set \`compatibility_date\` to ${microtaskCheckpointDate} or later in your wrangler config, and remove \`disable_weak_ref\` from \`compatibility_flags\` if set.`;

export function usesMessagePortScheduler(nextConfig: NextConfig): boolean {
	const config: CacheComponentsNextConfig = nextConfig;
	return config.experimental?.sequentialTaskScheduling === "unstable_message-port";
}

export const messagePortSchedulerError =
	'Cache Components on Workers does not support `experimental.sequentialTaskScheduling: "unstable_message-port"`: the render stages after the first one would never run. Remove the option from your Next.js config, or set it to "unstable_timer".';

export function checkTimerGroups(serverBundle: string, nextVersion: string): void {
	if (!/\._idleStart\s*=/.test(serverBundle)) {
		throw new Error(
			`Cache Components is enabled but Next.js ${nextVersion} no longer groups the timers of a render stage with \`_idleStart\`. OpenNext cannot keep the stages of a render apart on Workers. Please report this to @opennextjs/cloudflare.`
		);
	}
}
