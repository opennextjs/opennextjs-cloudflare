import { error } from "@opennextjs/aws/adapters/logger.js";
import type {
	CacheEntryType,
	CacheValue,
	IncrementalCache,
	WithLastModified,
} from "@opennextjs/aws/types/overrides.js";
import { IgnorableError } from "@opennextjs/aws/utils/error.js";

import { getCloudflareContext } from "../../cloudflare-context.js";
import { computeCacheKey, debugCache } from "../internal.js";

export const NAME = "cf-r2-incremental-cache";

export const BINDING_NAME = "NEXT_INC_CACHE_R2_BUCKET";

export const PREFIX_ENV_NAME = "NEXT_INC_CACHE_R2_PREFIX";

export const TIMEOUT_ENV_NAME = "NEXT_INC_CACHE_R2_TIMEOUT_MS";

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * An instance of the Incremental Cache that uses an R2 bucket (`NEXT_INC_CACHE_R2_BUCKET`) as it's
 * underlying data store.
 *
 * The directory that the cache entries are stored in can be configured with the `NEXT_INC_CACHE_R2_PREFIX`
 * environment variable, and defaults to `incremental-cache`.
 *
 * Each R2 operation gives up after `NEXT_INC_CACHE_R2_TIMEOUT_MS` milliseconds (10 seconds when unset or not a
 * positive integer), so a call
 * that never settles cannot hold the request open. A `get` that times out is a cache miss.
 */
class R2IncrementalCache implements IncrementalCache {
	readonly name = NAME;

	async get<CacheType extends CacheEntryType = "cache">(
		key: string,
		cacheType?: CacheType
	): Promise<WithLastModified<CacheValue<CacheType>> | null> {
		const r2 = getCloudflareContext().env[BINDING_NAME];
		if (!r2) throw new IgnorableError("No R2 bucket");

		debugCache("R2IncrementalCache", `get ${key}`);

		try {
			return await this.withTimeout(async () => {
				const r2Object = await r2.get(this.getR2Key(key, cacheType));
				if (!r2Object) return null;

				return {
					value: await r2Object.json(),
					lastModified: r2Object.uploaded.getTime(),
				};
			});
		} catch (e) {
			error("Failed to get from cache", e);
			return null;
		}
	}

	async set<CacheType extends CacheEntryType = "cache">(
		key: string,
		value: CacheValue<CacheType>,
		cacheType?: CacheType
	): Promise<void> {
		const r2 = getCloudflareContext().env[BINDING_NAME];
		if (!r2) throw new IgnorableError("No R2 bucket");

		debugCache("R2IncrementalCache", `set ${key}`);

		try {
			await this.withTimeout(() => r2.put(this.getR2Key(key, cacheType), JSON.stringify(value)));
		} catch (e) {
			error("Failed to set to cache", e);
		}
	}

	async delete(key: string): Promise<void> {
		const r2 = getCloudflareContext().env[BINDING_NAME];
		if (!r2) throw new IgnorableError("No R2 bucket");

		debugCache("R2IncrementalCache", `delete ${key}`);

		try {
			await this.withTimeout(() => r2.delete(this.getR2Key(key)));
		} catch (e) {
			error("Failed to delete from cache", e);
		}
	}

	/**
	 * Runs an R2 operation, rejecting if it does not settle within the configured timeout.
	 *
	 * @param operation The R2 operation.
	 * @returns The result of the operation.
	 */
	protected async withTimeout<T>(operation: () => Promise<T>): Promise<T> {
		const configuredTimeoutMs = Number(getCloudflareContext().env[TIMEOUT_ENV_NAME]);
		// Fall back to the default when the variable is unset or not a positive integer
		const timeoutMs =
			Number.isSafeInteger(configuredTimeoutMs) && configuredTimeoutMs > 0
				? configuredTimeoutMs
				: DEFAULT_TIMEOUT_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				operation(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error(`R2 operation timed out after ${timeoutMs}ms`)),
						timeoutMs
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	protected getR2Key(key: string, cacheType?: CacheEntryType): string {
		return computeCacheKey(key, {
			prefix: getCloudflareContext().env[PREFIX_ENV_NAME],
			buildId: process.env.OPEN_NEXT_BUILD_ID,
			cacheType,
		});
	}
}

export default new R2IncrementalCache();
