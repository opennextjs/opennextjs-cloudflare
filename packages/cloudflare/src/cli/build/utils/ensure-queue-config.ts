import logger from "@opennextjs/aws/logger.js";
import type { Unstable_Config } from "wrangler";

/**
 * Warns when the Durable Object queue is configured without the `WORKER_SELF_REFERENCE` service binding.
 *
 * `DOQueueHandler` revalidates pages through `WORKER_SELF_REFERENCE`.
 * Without it, every revalidation fails and the cached pages are never refreshed.
 *
 * A queue bound to a Durable Object in another Worker (`script_name`) is not checked.
 *
 * @param wranglerConfig - The wrangler configuration for the selected environment.
 *                         Wrangler resolves its `name` for that environment (e.g. `<name>-<env>`).
 */
export function ensureQueueConfig(wranglerConfig: Unstable_Config): void {
	const hasLocalQueue = wranglerConfig.durable_objects.bindings.some(
		({ name, script_name }) => name === "NEXT_CACHE_DO_QUEUE" && script_name === undefined
	);
	const hasSelfReference = wranglerConfig.services?.some(
		({ binding }) => binding === "WORKER_SELF_REFERENCE"
	);

	if (hasLocalQueue && !hasSelfReference) {
		logger.warn(
			"The `NEXT_CACHE_DO_QUEUE` Durable Object requires a `WORKER_SELF_REFERENCE` service binding to revalidate pages.\n" +
				`Add \`{ "binding": "WORKER_SELF_REFERENCE", "service": "${wranglerConfig.name ?? "<worker-name>"}" }\` to \`services\` in your wrangler configuration.`
		);
	}
}
