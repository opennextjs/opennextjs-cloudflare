import logger from "@opennextjs/aws/logger.js";
import type { Unstable_Config } from "wrangler";

import type { OpenNextConfig } from "../../../api/config.js";
import {
	BINDING_NAME as KV_CACHE_BINDING_NAME,
	NAME as KV_CACHE_NAME,
} from "../../../api/overrides/incremental-cache/kv-incremental-cache.js";
import {
	BINDING_NAME as R2_CACHE_BINDING_NAME,
	NAME as R2_CACHE_NAME,
} from "../../../api/overrides/incremental-cache/r2-incremental-cache.js";
import { NAME as DO_QUEUE_NAME } from "../../../api/overrides/queue/do-queue.js";
import { NAME as MEMORY_QUEUE_NAME } from "../../../api/overrides/queue/memory-queue.js";
import {
	BINDING_NAME as D1_TAG_BINDING_NAME,
	NAME as D1_TAG_NAME,
} from "../../../api/overrides/tag-cache/d1-next-tag-cache.js";
import { NAME as DO_SHARDED_TAG_NAME } from "../../../api/overrides/tag-cache/do-sharded-tag-cache.js";
import {
	BINDING_NAME as KV_TAG_BINDING_NAME,
	NAME as KV_TAG_NAME,
} from "../../../api/overrides/tag-cache/kv-next-tag-cache.js";

type BindingRequirement = {
	/** The wrangler configuration key that declares the binding. */
	key: "kv_namespaces" | "r2_buckets" | "d1_databases" | "durable_objects" | "services";
	/** The name of the binding. */
	binding: string;
};

/**
 * The binding each Cloudflare override reads from `getCloudflareContext().env`, by override name.
 */
const REQUIREMENTS: Record<string, BindingRequirement> = {
	[MEMORY_QUEUE_NAME]: { key: "services", binding: "WORKER_SELF_REFERENCE" },
	[DO_QUEUE_NAME]: { key: "durable_objects", binding: "NEXT_CACHE_DO_QUEUE" },
	[R2_CACHE_NAME]: { key: "r2_buckets", binding: R2_CACHE_BINDING_NAME },
	[KV_CACHE_NAME]: { key: "kv_namespaces", binding: KV_CACHE_BINDING_NAME },
	[D1_TAG_NAME]: { key: "d1_databases", binding: D1_TAG_BINDING_NAME },
	[KV_TAG_NAME]: { key: "kv_namespaces", binding: KV_TAG_BINDING_NAME },
	[DO_SHARDED_TAG_NAME]: { key: "durable_objects", binding: "NEXT_TAG_CACHE_DO_SHARDED" },
};

/**
 * The prefix added to the name of an override by the wrappers shipped with the adapter
 * (`withFilter` for tag caches, `queue-cache` for queues).
 * `withRegionalCache` keeps the name of the incremental cache it wraps.
 */
const WRAPPER_PREFIXES = ["filtered-", "cached-"];

/**
 * Returns the wrangler configuration key and the snippet to add to declare a binding.
 */
function describeBinding(
	{ key, binding }: BindingRequirement,
	wranglerConfig: Unstable_Config
): { key: string; snippet: string } {
	switch (key) {
		case "services":
			return {
				key,
				snippet: `{ "binding": "${binding}", "service": "${wranglerConfig.name ?? "<worker-name>"}" }`,
			};
		case "durable_objects":
			return {
				key: "durable_objects.bindings",
				snippet: `{ "name": "${binding}", "class_name": "<class-name>" }`,
			};
		case "kv_namespaces":
			return { key, snippet: `{ "binding": "${binding}", "id": "<kv-namespace-id>" }` };
		case "r2_buckets":
			return { key, snippet: `{ "binding": "${binding}", "bucket_name": "<r2-bucket-name>" }` };
		case "d1_databases":
			return {
				key,
				snippet: `{ "binding": "${binding}", "database_name": "<database-name>", "database_id": "<database-id>" }`,
			};
	}
}

function hasBinding({ key, binding }: BindingRequirement, wranglerConfig: Unstable_Config): boolean {
	if (key === "durable_objects") {
		return wranglerConfig.durable_objects.bindings.some(({ name }) => name === binding);
	}
	return Boolean(wranglerConfig[key]?.some((entry) => entry.binding === binding));
}

/**
 * Resolves the name of an override.
 *
 * @returns The name, or `undefined` when the override is an included one (e.g. `"dummy"`) or cannot be loaded.
 */
async function resolveOverrideName(value: unknown): Promise<string | undefined> {
	if (typeof value !== "function") {
		return undefined;
	}
	try {
		const { name } = (await value()) as { name?: unknown };
		return typeof name === "string" ? name : undefined;
	} catch {
		// The override is loaded again by the build, which reports the failure.
		return undefined;
	}
}

/**
 * Warns when a Cloudflare override is configured without the binding it reads from the environment.
 *
 * Without the binding the override fails at runtime (or silently does nothing),
 * e.g. memory queue revalidations are dropped without `WORKER_SELF_REFERENCE`.
 *
 * Overrides that are not shipped by the adapter, or wrapped by a wrapper that renames them, are not checked.
 *
 * @param config - The OpenNext configuration.
 * @param wranglerConfig - The wrangler configuration for the selected environment.
 *                         Wrangler resolves its `name` for that environment (e.g. `<name>-<env>`).
 */
export async function ensureCacheBindings(
	config: OpenNextConfig,
	wranglerConfig: Unstable_Config
): Promise<void> {
	const { incrementalCache, tagCache, queue } = config.default?.override ?? {};

	const names = new Set<string>();
	for (const override of [incrementalCache, tagCache, queue]) {
		const name = await resolveOverrideName(override);
		if (name === undefined) {
			continue;
		}
		const prefix = WRAPPER_PREFIXES.find((prefix) => name.startsWith(prefix));
		names.add(prefix ? name.slice(prefix.length) : name);
	}

	for (const name of names) {
		const requirement = Object.hasOwn(REQUIREMENTS, name) ? REQUIREMENTS[name] : undefined;
		if (!requirement || hasBinding(requirement, wranglerConfig)) {
			continue;
		}
		const { key, snippet } = describeBinding(requirement, wranglerConfig);
		logger.warn(
			`The \`${name}\` override requires a \`${requirement.binding}\` binding.\n` +
				`Add \`${snippet}\` to \`${key}\` in your wrangler configuration.`
		);
	}
}
