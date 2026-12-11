import logger from "@opennextjs/aws/logger.js";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Unstable_Config } from "wrangler";

import type { OpenNextConfig } from "../../../api/config.js";
import { ensureCacheBindings } from "./ensure-cache-bindings.js";

vi.mock("@opennextjs/aws/logger.js", () => ({ default: { warn: vi.fn() } }));

beforeEach(() => {
	vi.clearAllMocks();
});

type Override = "incrementalCache" | "tagCache" | "queue";

function openNextConfig(overrides: Partial<Record<Override, unknown>>) {
	return { default: { override: overrides } } as unknown as OpenNextConfig;
}

function overrideNamed(name: string) {
	return () => Promise.resolve({ name });
}

function wrangler(config: object = {}) {
	return {
		name: "my-app",
		durable_objects: { bindings: [] },
		kv_namespaces: [],
		r2_buckets: [],
		d1_databases: [],
		services: [],
		...config,
	} as unknown as Unstable_Config;
}

describe("ensureCacheBindings", () => {
	test.each([
		["queue", "memory-queue", "WORKER_SELF_REFERENCE", '"service": "my-app"', "services"],
		["queue", "durable-queue", "NEXT_CACHE_DO_QUEUE", '"class_name"', "durable_objects.bindings"],
		[
			"incrementalCache",
			"cf-r2-incremental-cache",
			"NEXT_INC_CACHE_R2_BUCKET",
			'"bucket_name"',
			"r2_buckets",
		],
		["incrementalCache", "cf-kv-incremental-cache", "NEXT_INC_CACHE_KV", '"id"', "kv_namespaces"],
		["tagCache", "d1-next-mode-tag-cache", "NEXT_TAG_CACHE_D1", '"database_id"', "d1_databases"],
		["tagCache", "kv-next-mode-tag-cache", "NEXT_TAG_CACHE_KV", '"id"', "kv_namespaces"],
		[
			"tagCache",
			"do-sharded-tag-cache",
			"NEXT_TAG_CACHE_DO_SHARDED",
			'"class_name"',
			"durable_objects.bindings",
		],
	] as const)("warns when the %s `%s` has no `%s` binding", async (type, name, binding, snippet, key) => {
		await ensureCacheBindings(openNextConfig({ [type]: overrideNamed(name) }), wrangler());

		expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`\`${binding}\``));
		expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(snippet));
		expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`to \`${key}\``));
	});

	test.each([
		["queue", "memory-queue", { services: [{ binding: "WORKER_SELF_REFERENCE", service: "my-app" }] }],
		[
			"queue",
			"durable-queue",
			{ durable_objects: { bindings: [{ name: "NEXT_CACHE_DO_QUEUE", class_name: "DOQueueHandler" }] } },
		],
		[
			"incrementalCache",
			"cf-r2-incremental-cache",
			{ r2_buckets: [{ binding: "NEXT_INC_CACHE_R2_BUCKET" }] },
		],
		["incrementalCache", "cf-kv-incremental-cache", { kv_namespaces: [{ binding: "NEXT_INC_CACHE_KV" }] }],
		["tagCache", "d1-next-mode-tag-cache", { d1_databases: [{ binding: "NEXT_TAG_CACHE_D1" }] }],
		["tagCache", "kv-next-mode-tag-cache", { kv_namespaces: [{ binding: "NEXT_TAG_CACHE_KV" }] }],
		[
			"tagCache",
			"do-sharded-tag-cache",
			{
				durable_objects: {
					bindings: [{ name: "NEXT_TAG_CACHE_DO_SHARDED", class_name: "DOShardedTagCache" }],
				},
			},
		],
	] as const)("does not warn when the %s `%s` binding is configured", async (type, name, config) => {
		await ensureCacheBindings(openNextConfig({ [type]: overrideNamed(name) }), wrangler(config));

		expect(logger.warn).not.toHaveBeenCalled();
	});

	test("warns when the binding is declared under another binding type", async () => {
		await ensureCacheBindings(
			openNextConfig({ incrementalCache: overrideNamed("cf-r2-incremental-cache") }),
			wrangler({ kv_namespaces: [{ binding: "NEXT_INC_CACHE_R2_BUCKET" }] })
		);

		expect(logger.warn).toHaveBeenCalledOnce();
	});

	test("checks the override behind a wrapper that renames it", async () => {
		await ensureCacheBindings(
			openNextConfig({
				queue: overrideNamed("cached-memory-queue"),
				tagCache: overrideNamed("filtered-d1-next-mode-tag-cache"),
			}),
			wrangler()
		);

		expect(logger.warn).toHaveBeenCalledTimes(2);
		expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("`WORKER_SELF_REFERENCE`"));
		expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("`NEXT_TAG_CACHE_D1`"));
	});

	test("warns once per missing override", async () => {
		await ensureCacheBindings(
			openNextConfig({
				incrementalCache: overrideNamed("cf-kv-incremental-cache"),
				tagCache: overrideNamed("kv-next-mode-tag-cache"),
			}),
			wrangler()
		);

		expect(logger.warn).toHaveBeenCalledTimes(2);
	});

	test.each([
		["included overrides", openNextConfig({ incrementalCache: "dummy", tagCache: "dummy", queue: "direct" })],
		[
			"unknown overrides",
			openNextConfig({ queue: overrideNamed("my-queue"), tagCache: overrideNamed("toString") }),
		],
		[
			"overrides that cannot be loaded",
			openNextConfig({
				queue: () => {
					throw new Error("boom");
				},
			}),
		],
		["no overrides", openNextConfig({})],
		["no default function", {} as OpenNextConfig],
	])("does not warn for %s", async (_, config) => {
		await ensureCacheBindings(config, wrangler());

		expect(logger.warn).not.toHaveBeenCalled();
	});
});
