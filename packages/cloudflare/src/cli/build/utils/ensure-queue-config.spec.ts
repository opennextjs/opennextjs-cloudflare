import logger from "@opennextjs/aws/logger.js";
import { describe, expect, test, vi } from "vitest";
import type { Unstable_Config } from "wrangler";

import { ensureQueueConfig } from "./ensure-queue-config.js";

vi.mock("@opennextjs/aws/logger.js", () => ({ default: { warn: vi.fn() } }));

const queue = { name: "NEXT_CACHE_DO_QUEUE", class_name: "DOQueueHandler" };
const selfReference = { binding: "WORKER_SELF_REFERENCE", service: "my-app" };

function config(bindings: object[], services: object[] = []) {
	return { name: "my-app", durable_objects: { bindings }, services } as Unstable_Config;
}

describe("ensureQueueConfig", () => {
	test("warns with the binding to add when the queue has no self reference", () => {
		ensureQueueConfig(config([queue]));

		expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining('{ "binding": "WORKER_SELF_REFERENCE", "service": "my-app" }')
		);
	});

	test.each([
		["there is no queue", config([])],
		["the self reference is configured", config([queue], [selfReference])],
		["the queue runs in another Worker", config([{ ...queue, script_name: "other" }])],
	])("does not warn when %s", (_, wranglerConfig) => {
		ensureQueueConfig(wranglerConfig);

		expect(logger.warn).not.toHaveBeenCalled();
	});
});
