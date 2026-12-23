import { error } from "@opennextjs/aws/adapters/logger.js";
import type { Queue, QueueMessage } from "@opennextjs/aws/types/overrides.js";
import { IgnorableError } from "@opennextjs/aws/utils/error.js";

import { getCloudflareContext } from "../../cloudflare-context.js";

/**
 * Time in milliseconds after which `send` stops waiting for the durable object.
 *
 * It is longer than the default revalidation timeout of the durable object (10s): when the maximum number
 * of revalidations is reached, `revalidate` only answers once one of them ends.
 */
const SEND_TIMEOUT_MS = 15_000;

export default {
	name: "durable-queue",
	send: async (msg: QueueMessage) => {
		const durableObject = getCloudflareContext().env.NEXT_CACHE_DO_QUEUE;
		if (!durableObject) throw new IgnorableError("No durable object binding for cache revalidation");

		const id = durableObject.idFromName(msg.MessageGroupId);
		const stub = durableObject.get(id);

		let timer: ReturnType<typeof setTimeout> | undefined;
		// Resolves instead of rejecting: the cache interceptor drops the cached page when `send` rejects
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(() => {
				error(
					`The durable object queue did not answer within ${SEND_TIMEOUT_MS}ms for ${msg.MessageBody.url}`
				);
				resolve();
			}, SEND_TIMEOUT_MS);
		});

		try {
			await Promise.race([
				stub.revalidate({
					...msg,
				}),
				timeout,
			]);
		} finally {
			clearTimeout(timer);
		}
	},
} satisfies Queue;
