import { debug, error, warn } from "@opennextjs/aws/adapters/logger.js";
import type { QueueMessage } from "@opennextjs/aws/types/overrides.js";
import { ISR_HEADER, PRERENDER_REVALIDATE_HEADER } from "@opennextjs/aws/utils/cacheHeaders.js";
import {
	FatalError,
	IgnorableError,
	isOpenNextError,
	RecoverableError,
} from "@opennextjs/aws/utils/error.js";
import { DurableObject } from "cloudflare:workers";

import { isRevalidatedResponse } from "../overrides/internal.js";

/** Default maximum number of revalidations running at the same time. */
const DEFAULT_MAX_REVALIDATION = 5;
/** Default time in milliseconds after which a revalidation request is aborted. */
const DEFAULT_REVALIDATION_TIMEOUT_MS = 10_000;
/** Default base interval in milliseconds of the exponential backoff between retries. */
const DEFAULT_RETRY_INTERVAL_MS = 2_000;
/** Default maximum number of retries of a failed revalidation. */
const DEFAULT_MAX_RETRIES = 6;

/** A failed revalidation waiting to be retried. */
interface FailedState {
	/** Message of the failed revalidation. */
	msg: QueueMessage;
	/** Number of failed attempts so far. */
	retryCount: number;
	/** Time in milliseconds (epoch) after which the revalidation should be retried. */
	nextAlarmMs: number;
}

/**
 * Durable Object that runs the ISR revalidations sent by the `durable-queue` queue override.
 *
 * A route is revalidated by sending a `HEAD` request to the Worker itself through the
 * `WORKER_SELF_REFERENCE` service binding. Revalidations are deduplicated by `MessageDeduplicationId`
 * and at most `maxRevalidations` of them run at the same time.
 *
 * Failed revalidations are retried from an alarm with an exponential backoff, up to `maxRetries` times.
 *
 * Unless `NEXT_CACHE_DO_QUEUE_DISABLE_SQLITE` is set, SQLite stores:
 * - the failed revalidations (`failed_state` table), so they are restored after a restart;
 * - the start time of the last successful revalidation of each route (`sync` table), so messages sent
 *   from a stale copy of an eventually consistent incremental cache are skipped.
 *
 * Rows written by other builds are deleted on startup.
 */
export class DOQueueHandler extends DurableObject<CloudflareEnv> {
	/**
	 * Revalidations in progress, keyed by deduplication id.
	 *
	 * Used to dedupe messages and to limit the number of concurrent revalidations.
	 * It is only kept in memory: revalidations run in `waitUntil`, so the Durable Object is expected to
	 * stay alive until they end.
	 */
	protected ongoingRevalidations = new Map<string, Promise<void>>();

	/** SQLite storage of the Durable Object. */
	protected sql: SqlStorage;

	/**
	 * Failed revalidations waiting to be retried by the alarm, keyed by deduplication id.
	 *
	 * Messages with a deduplication id in this map are skipped by `revalidate`.
	 * Entries are persisted to the `failed_state` table unless SQLite is disabled.
	 */
	protected routeInFailedState = new Map<string, FailedState>();

	/** Service binding to the Worker itself, used to send the revalidation requests. */
	protected service: NonNullable<CloudflareEnv["WORKER_SELF_REFERENCE"]>;

	// Configurable params
	/**
	 * Maximum number of revalidations running at the same time.
	 *
	 * Set with `NEXT_CACHE_DO_QUEUE_MAX_REVALIDATION`, defaults to {@link DEFAULT_MAX_REVALIDATION}.
	 */
	protected readonly maxRevalidations: number;
	/**
	 * Time in milliseconds after which a revalidation request is aborted.
	 *
	 * Set with `NEXT_CACHE_DO_QUEUE_REVALIDATION_TIMEOUT_MS`, defaults to {@link DEFAULT_REVALIDATION_TIMEOUT_MS}.
	 */
	protected readonly revalidationTimeout: number;
	/**
	 * Base interval in milliseconds of the exponential backoff between retries.
	 *
	 * Set with `NEXT_CACHE_DO_QUEUE_RETRY_INTERVAL_MS`, defaults to {@link DEFAULT_RETRY_INTERVAL_MS}.
	 */
	protected readonly revalidationRetryInterval: number;
	/**
	 * Maximum number of retries of a failed revalidation.
	 *
	 * Set with `NEXT_CACHE_DO_QUEUE_MAX_RETRIES`, defaults to {@link DEFAULT_MAX_RETRIES}.
	 */
	protected readonly maxRetries: number;
	/**
	 * Whether SQLite is disabled.
	 *
	 * Set `NEXT_CACHE_DO_QUEUE_DISABLE_SQLITE` to `"true"` to disable it. Failed revalidations are then lost
	 * on restart and messages are never skipped based on the last successful revalidation.
	 */
	protected readonly disableSQLite: boolean;

	/**
	 * Creates the queue and restores its persisted state.
	 *
	 * The state is restored in `blockConcurrencyWhile`, so no event is handled before it is ready.
	 *
	 * @param ctx Durable Object state and storage.
	 * @param env Cloudflare environment with the service binding and the queue configuration.
	 * @throws {IgnorableError} When the `WORKER_SELF_REFERENCE` service binding is missing.
	 */
	constructor(ctx: DurableObjectState, env: CloudflareEnv) {
		super(ctx, env);
		// If there is no service binding, we throw an error because we can't revalidate without it
		if (!env.WORKER_SELF_REFERENCE) {
			throw new IgnorableError("No service binding for cache revalidation worker");
		}
		this.service = env.WORKER_SELF_REFERENCE;
		this.sql = ctx.storage.sql;

		this.maxRevalidations = parseIntEnv(env.NEXT_CACHE_DO_QUEUE_MAX_REVALIDATION, DEFAULT_MAX_REVALIDATION);
		this.revalidationTimeout = parseIntEnv(
			env.NEXT_CACHE_DO_QUEUE_REVALIDATION_TIMEOUT_MS,
			DEFAULT_REVALIDATION_TIMEOUT_MS
		);
		this.revalidationRetryInterval = parseIntEnv(
			env.NEXT_CACHE_DO_QUEUE_RETRY_INTERVAL_MS,
			DEFAULT_RETRY_INTERVAL_MS
		);
		this.maxRetries = parseIntEnv(env.NEXT_CACHE_DO_QUEUE_MAX_RETRIES, DEFAULT_MAX_RETRIES);

		this.disableSQLite = env.NEXT_CACHE_DO_QUEUE_DISABLE_SQLITE === "true";

		// We restore the state
		ctx.blockConcurrencyWhile(async () => {
			debug(`Restoring the state of the durable object`);
			await this.initState();
		});

		debug(`Durable object initialized`);
	}

	/**
	 * Starts the revalidation of a route.
	 *
	 * The message is skipped when a revalidation with the same deduplication id is in progress, when it
	 * is in the failed state (the alarm retries it), or when the route was successfully revalidated after
	 * the message's `lastModified`.
	 *
	 * When `maxRevalidations` revalidations are in progress, waits until one of them ends.
	 * The revalidation then runs in `waitUntil`: the returned promise does not wait for it.
	 *
	 * @param msg Message sent by the queue override.
	 * @returns A promise that resolves once the revalidation is started or skipped.
	 * @throws When a revalidation it waits for rejects (see `executeRevalidation`).
	 */
	async revalidate(msg: QueueMessage) {
		if (this.ongoingRevalidations.size > 2 * this.maxRevalidations) {
			warn(
				`Your durable object has 2 times the maximum number of revalidations (${this.maxRevalidations}) in progress. If this happens often, you should consider increasing the NEXT_CACHE_DO_QUEUE_MAX_REVALIDATION or the number of durable objects with the MAX_REVALIDATE_CONCURRENCY env var.`
			);
		}
		// If there is already an ongoing revalidation, we don't need to revalidate again
		if (this.ongoingRevalidations.has(msg.MessageDeduplicationId)) return;

		// The route is already in a failed state, it will be retried later
		if (this.routeInFailedState.has(msg.MessageDeduplicationId)) return;

		// The route was revalidated after the message was sent, the message comes from a stale copy of the cache
		if (this.checkSyncTable(msg)) return;

		if (this.ongoingRevalidations.size >= this.maxRevalidations) {
			debug(
				`The maximum number of revalidations (${this.maxRevalidations}) is reached. Blocking until one of the revalidations finishes.`
			);
			// We don't use `blockConcurrencyWhile` here because it blocks the whole durable object for 30 seconds
			// if we exceed the max revalidations too fast
			while (this.ongoingRevalidations.size >= this.maxRevalidations) {
				const ongoingRevalidations = this.ongoingRevalidations.values();
				debug(`Waiting for one of the revalidations to finish`);
				await Promise.race(ongoingRevalidations);
			}
		}

		const revalidationPromise = this.executeRevalidation(msg);

		// We store the promise to dedupe the revalidation
		this.ongoingRevalidations.set(msg.MessageDeduplicationId, revalidationPromise);

		this.ctx.waitUntil(revalidationPromise);
	}

	/**
	 * Retries the failed revalidations when the alarm fires.
	 *
	 * Retries, one after the other, every failed revalidation that is due. A retry that fails again is
	 * added back to the failed state, which sets a new alarm if needed. An alarm is then scheduled
	 * if needed for the failed revalidations that were not retried.
	 *
	 * @returns A promise that resolves when all the retries are done and the next alarm is set if needed.
	 * @throws When a retry rejects (see `executeRevalidation`), or when reading or setting the alarm fails.
	 */
	override async alarm() {
		const currentDateTime = Date.now();
		// The events that are due
		const expiredEvents = Array.from(this.routeInFailedState.values()).filter(
			({ nextAlarmMs }) => nextAlarmMs <= currentDateTime
		);
		for (const event of expiredEvents) {
			debug(`Retrying revalidation for ${getRouteKey(event.msg)}`);
			await this.executeRevalidation(event.msg);
		}
		// Without an alarm, the remaining events would stay in the failed state and `revalidate` would skip them
		await this.addAlarm();
	}

	/**
	 * Revalidates a route, then updates the failed state and the sync table.
	 *
	 * Sends a `HEAD` request to the route through the service binding, with the preview mode id inlined
	 * at build time in `x-prerender-revalidate`. The request is aborted after `revalidationTimeout`, and the
	 * timer is cleared when the revalidation ends.
	 *
	 * The outcome depends on the response:
	 * - `200` accepted by `isRevalidatedResponse`: success, the start time is stored in the sync table and
	 *   the route is removed from the failed state;
	 * - any other `200`: logged as a `FatalError`, the route is removed from the failed state;
	 * - `404`: logged as an `IgnorableError`, the route is removed from the failed state;
	 * - `500`: logged as an `IgnorableError`, the route is added to the failed state;
	 * - any other status: logged as a `RecoverableError`, the route is added to the failed state.
	 *
	 * Any other error (network error, timeout, ...) is logged and adds the route to the failed state.
	 * When done, the deduplication id is removed from `ongoingRevalidations` and the response body is
	 * cancelled.
	 *
	 * @param msg Message of the route to revalidate.
	 * @returns A promise that resolves when the revalidation is done.
	 * @throws When adding the route to the failed state fails after an unexpected error.
	 */
	protected async executeRevalidation(msg: QueueMessage) {
		let response: Response | undefined;
		// Not `AbortSignal.timeout()`: its timer can not be cleared, and a pending timer keeps the Durable Object
		// in memory and billed for duration until it fires, so every revalidation was billed for the whole timeout.
		// See https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/
		const abortController = new AbortController();
		const timeoutId = setTimeout(
			() => abortController.abort(new DOMException("The revalidation timed out", "TimeoutError")),
			this.revalidationTimeout
		);
		// Stored as `lastSuccess`: the entry written by this revalidation has a later `lastModified`, so it is
		// not skipped once stale. The end time would be later than that `lastModified`.
		// `Date.now()` is the time of the last I/O, see https://developers.cloudflare.com/workers/reference/security-model/
		const revalidationStartSeconds = Math.floor(Date.now() / 1000);
		try {
			const routeKey = getRouteKey(msg);
			debug(`Revalidating ${routeKey}`);
			const protocol = msg.MessageBody.host.includes("localhost") ? "http" : "https";

			response = await this.service.fetch(`${protocol}://${routeKey}`, {
				method: "HEAD",
				headers: {
					// This is defined during build
					[PRERENDER_REVALIDATE_HEADER]: process.env.__NEXT_PREVIEW_MODE_ID!,
					[ISR_HEADER]: "1",
				},
				signal: abortController.signal,
			});
			// Now we need to handle errors from the fetch
			if (response.status === 200 && !isRevalidatedResponse(response)) {
				this.removeFromFailedState(msg.MessageDeduplicationId);
				throw new FatalError(
					`The revalidation for ${routeKey} cannot be done. This error should never happen.`
				);
			} else if (response.status === 404) {
				// The page is not found, we should not revalidate it
				// We remove the route from the failed state because it might be expected (e.g. a route that was deleted)
				this.removeFromFailedState(msg.MessageDeduplicationId);
				throw new IgnorableError(
					`The revalidation for ${routeKey} cannot be done because the page is not found. It's either expected or an error in user code itself`
				);
			} else if (response.status === 500) {
				// A server error occurred, we should retry

				await this.addToFailedState(msg);

				throw new IgnorableError(`Something went wrong while revalidating ${routeKey}`);
			} else if (response.status !== 200) {
				// An unknown error occurred, most likely from something in user code like missing auth in the middleware
				// We retry in this case as well
				await this.addToFailedState(msg);

				throw new RecoverableError(`An unknown error occurred while revalidating ${routeKey}`);
			}
			// Everything went well, we can update the sync table
			if (!this.disableSQLite) {
				this.sql.exec(
					"INSERT OR REPLACE INTO sync (id, lastSuccess, buildId) VALUES (?, ?, ?)",
					// We cannot use the deduplication id because it's not unique per route - every time a route is revalidated, the deduplication id is different.
					routeKey,
					revalidationStartSeconds,
					process.env.__OPEN_NEXT_BUILD_ID
				);
			}
			// If everything went well, we can remove the route from the failed state
			this.removeFromFailedState(msg.MessageDeduplicationId);
		} catch (e) {
			if (!isOpenNextError(e)) {
				await this.addToFailedState(msg);
			}
			error(e);
		} finally {
			this.ongoingRevalidations.delete(msg.MessageDeduplicationId);
			// Cancel the stream when it has not been consumed
			try {
				await response?.body?.cancel();
			} catch {
				// Ignore errors when the stream was actually consumed
			} finally {
				// Cleared after the body is cancelled, so the timeout still bounds a cancellation that never ends.
				clearTimeout(timeoutId);
			}
		}
	}

	/**
	 * Adds a route to the failed state, or updates its entry, and makes sure an alarm retries it.
	 *
	 * The first retry is scheduled 2 seconds later. The next ones are scheduled
	 * `2 ** (retryCount + 1) * revalidationRetryInterval` later, where `retryCount` is the number of
	 * previous failures. Once the route has failed `maxRetries` times, an error is logged and the route is
	 * removed from the failed state instead.
	 *
	 * The entry is persisted to the `failed_state` table unless SQLite is disabled.
	 *
	 * @param msg Message of the failed revalidation.
	 * @returns A promise that resolves when the failed state is updated and the alarm is set if needed.
	 * @throws When the SQL write, or reading or setting the alarm fails.
	 */
	protected async addToFailedState(msg: QueueMessage) {
		debug(`Adding ${getRouteKey(msg)} to the failed state`);
		const existingFailedState = this.routeInFailedState.get(msg.MessageDeduplicationId);

		let updatedFailedState: FailedState;

		if (existingFailedState) {
			if (existingFailedState.retryCount >= this.maxRetries) {
				error(
					`The revalidation for ${getRouteKey(msg)} has failed after ${this.maxRetries} retries. It will not be tried again, but subsequent ISR requests will retry.`
				);
				this.removeFromFailedState(msg.MessageDeduplicationId);
				return;
			}
			const nextAlarmMs =
				Date.now() + Math.pow(2, existingFailedState.retryCount + 1) * this.revalidationRetryInterval;
			updatedFailedState = {
				...existingFailedState,
				retryCount: existingFailedState.retryCount + 1,
				nextAlarmMs,
			};
		} else {
			updatedFailedState = {
				msg,
				retryCount: 1,
				nextAlarmMs: Date.now() + 2_000,
			};
		}
		this.routeInFailedState.set(msg.MessageDeduplicationId, updatedFailedState);
		if (!this.disableSQLite) {
			this.sql.exec(
				"INSERT OR REPLACE INTO failed_state (id, data, buildId) VALUES (?, ?, ?)",
				msg.MessageDeduplicationId,
				JSON.stringify(updatedFailedState),
				process.env.__OPEN_NEXT_BUILD_ID
			);
		}
		await this.addAlarm();
	}

	/**
	 * Removes a route from the failed state.
	 *
	 * Also deletes its persisted row so that `initState()` does not restore it. Every persisted row is in
	 * `routeInFailedState`, so the `DELETE` is skipped when the route is not there.
	 *
	 * @param id Deduplication id of the route.
	 * @throws When the SQL delete fails.
	 */
	protected removeFromFailedState(id: string) {
		if (this.routeInFailedState.delete(id) && !this.disableSQLite) {
			this.sql.exec("DELETE FROM failed_state WHERE id = ?", id);
		}
	}

	/**
	 * Sets an alarm for the earliest failed revalidation.
	 *
	 * Does nothing when no revalidation is in the failed state or when the existing alarm fires at or
	 * before that time. An alarm in the past fires right away, so an overdue revalidation (e.g. one that
	 * became due while the alarm was retrying others) is retried by the next alarm without waiting.
	 *
	 * @returns A promise that resolves when the alarm is checked and set if needed.
	 * @throws When reading or setting the alarm fails.
	 */
	protected async addAlarm() {
		if (this.routeInFailedState.size === 0) return;

		// An existing alarm in the past is about to run and is kept: `getAlarm()` returns its time when
		// called from the constructor on the wakeup for that alarm, or while the platform retries a failed
		// `alarm()`.
		const existingAlarm = await this.ctx.storage.getAlarm({ allowConcurrency: false });
		const nextAlarmToSetup = Math.min(
			...Array.from(this.routeInFailedState.values(), ({ nextAlarmMs }) => nextAlarmMs)
		);
		if (existingAlarm !== null && existingAlarm <= nextAlarmToSetup) return;

		await this.ctx.storage.setAlarm(nextAlarmToSetup);
	}

	/**
	 * Restores the state persisted in SQLite.
	 *
	 * Creates the `failed_state` and `sync` tables, deletes the rows written by other builds, restores
	 * the failed revalidations and sets the alarm to retry them. Revalidations that were in progress are
	 * not restored, as their outcome is unknown. Does nothing when SQLite is disabled.
	 *
	 * @returns A promise that resolves when the state is restored.
	 * @throws When a SQL statement fails, a row cannot be parsed, or reading or setting the alarm fails.
	 */
	protected async initState() {
		if (this.disableSQLite) return;
		// We store the failed state as a blob, we don't want to do anything with it anyway besides restoring
		this.sql.exec("CREATE TABLE IF NOT EXISTS failed_state (id TEXT PRIMARY KEY, data TEXT, buildId TEXT)");

		// We create the sync table to handle eventually consistent incremental cache
		this.sql.exec("CREATE TABLE IF NOT EXISTS sync (id TEXT PRIMARY KEY, lastSuccess INTEGER, buildId TEXT)");

		// Before doing anything else, we clear the DB for any potential old data
		this.sql.exec("DELETE FROM failed_state WHERE buildId != ?", process.env.__OPEN_NEXT_BUILD_ID);
		this.sql.exec("DELETE FROM sync WHERE buildId != ?", process.env.__OPEN_NEXT_BUILD_ID);

		const failedStateCursor = this.sql.exec<{ id: string; data: string }>("SELECT * FROM failed_state");
		for (const row of failedStateCursor) {
			this.routeInFailedState.set(row.id, JSON.parse(row.data));
		}

		// Now that we have restored the failed state, we can restore the alarm as well
		await this.addAlarm();
	}

	/**
	 * Checks whether the route was successfully revalidated after the message's `lastModified`.
	 *
	 * This happens when the message comes from a stale copy of an eventually consistent incremental cache
	 * (e.g. KV, or a regional cache) read after the revalidation. Times are compared in seconds.
	 *
	 * A `lastModified` of `1` (entry stale by tag) or `0` (unknown) is not a time: such messages are never
	 * skipped.
	 *
	 * @param msg Message of the route to check.
	 * @returns `true` if the route was revalidated after the message's `lastModified`, `false` otherwise,
	 *   when `lastModified` is not a time, when SQLite is disabled, or when the query fails.
	 */
	protected checkSyncTable(msg: QueueMessage) {
		try {
			if (this.disableSQLite) return false;
			if (msg.MessageBody.lastModified <= 1) return false;
			return (
				this.sql
					.exec(
						"SELECT 1 FROM sync WHERE id = ? AND lastSuccess > ? LIMIT 1",
						getRouteKey(msg),
						Math.round(msg.MessageBody.lastModified / 1000)
					)
					.toArray().length > 0
			);
		} catch {
			return false;
		}
	}
}

/**
 * Parses an integer environment variable.
 *
 * @param value Value of the environment variable.
 * @param defaultValue Value returned when the variable is not set or empty.
 * @returns The parsed integer, or `defaultValue` when the variable is not set or empty.
 */
function parseIntEnv(value: string | undefined, defaultValue: number): number {
	return value ? parseInt(value) : defaultValue;
}

/**
 * Returns the key of the route revalidated by a message.
 *
 * @param msg Message of the route.
 * @returns The host followed by the url of the route, e.g. `example.com/page`.
 */
function getRouteKey(msg: QueueMessage): string {
	return `${msg.MessageBody.host}${msg.MessageBody.url}`;
}
