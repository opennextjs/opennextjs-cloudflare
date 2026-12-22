import type { BuildOptions } from "@opennextjs/aws/build/helper.js";
import {
	BaseOverride,
	LazyLoadedOverride,
	OpenNextConfig as AwsOpenNextConfig,
	type RoutePreloadingBehavior,
} from "@opennextjs/aws/types/open-next.js";
import type {
	CDNInvalidationHandler,
	IncrementalCache,
	Queue,
	TagCache,
} from "@opennextjs/aws/types/overrides.js";

import assetResolver from "./overrides/asset-resolver/index.js";

export type Override<T extends BaseOverride> = "dummy" | T | LazyLoadedOverride<T>;

/**
 * Cloudflare specific overrides.
 *
 * See the [Caching documentation](https://opennext.js.org/cloudflare/caching))
 */
export type CloudflareOverrides = {
	/**
	 * Sets the incremental cache implementation.
	 */
	incrementalCache?: Override<IncrementalCache>;

	/**
	 * Sets the tag cache implementation.
	 */
	tagCache?: Override<TagCache>;

	/**
	 * Sets the revalidation queue implementation
	 */
	queue?: "direct" | Override<Queue>;

	/**
	 * Sets the automatic cache purge implementation
	 */
	cachePurge?: Override<CDNInvalidationHandler>;

	/**
	 * Enable cache interception
	 * Should be `false` when PPR is used
	 * @default false
	 */
	enableCacheInterception?: boolean;

	/**
	 * Route preloading behavior.
	 * Using a value other than "none" can result in higher CPU usage on cold starts.
	 * @default "none"
	 */
	routePreloadingBehavior?: RoutePreloadingBehavior;
};

/**
 * Defines the OpenNext configuration that targets the Cloudflare adapter
 *
 * @param config options that enabled you to configure the application's behavior
 * @returns the OpenNext configuration object
 */
export function defineCloudflareConfig(config: CloudflareOverrides = {}): OpenNextConfig {
	const {
		incrementalCache,
		tagCache,
		queue,
		cachePurge,
		enableCacheInterception = false,
		routePreloadingBehavior = "none",
	} = config;

	return {
		default: {
			override: {
				wrapper: "cloudflare-node",
				converter: "edge",
				proxyExternalRequest: "fetch",
				incrementalCache: resolveIncrementalCache(incrementalCache),
				tagCache: resolveTagCache(tagCache),
				queue: resolveQueue(queue),
				cdnInvalidation: resolveCdnInvalidation(cachePurge),
			},
			routePreloadingBehavior,
		},
		// node:crypto is used to compute cache keys
		edgeExternals: ["node:crypto"],
		cloudflare: {
			useWorkerdCondition: true,
		},
		dangerous: {
			enableCacheInterception,
		},
		middleware: {
			external: true,
			override: {
				wrapper: "cloudflare-edge",
				converter: "edge",
				proxyExternalRequest: "fetch",
				incrementalCache: resolveIncrementalCache(incrementalCache),
				tagCache: resolveTagCache(tagCache),
				queue: resolveQueue(queue),
			},
			assetResolver: () => assetResolver,
		},
	};
}

function resolveIncrementalCache(value: CloudflareOverrides["incrementalCache"] = "dummy") {
	if (typeof value === "string") {
		return value;
	}

	return typeof value === "function" ? value : () => value;
}

function resolveTagCache(value: CloudflareOverrides["tagCache"] = "dummy") {
	if (typeof value === "string") {
		return value;
	}

	return typeof value === "function" ? value : () => value;
}

function resolveQueue(value: CloudflareOverrides["queue"] = "dummy") {
	if (typeof value === "string") {
		return value;
	}

	return typeof value === "function" ? value : () => value;
}

function resolveCdnInvalidation(value: CloudflareOverrides["cachePurge"] = "dummy") {
	if (typeof value === "string") {
		return value;
	}

	return typeof value === "function" ? value : () => value;
}

interface OpenNextConfig extends AwsOpenNextConfig {
	cloudflare?: {
		/**
		 * Whether to use the "workerd" build conditions when bundling the server and the Node.js middleware.
		 * It is recommended to set it to `true` so that code specifically targeted to the
		 * workerd runtime is bundled.
		 *
		 * See https://esbuild.github.io/api/#conditions
		 *
		 * @default true
		 */
		useWorkerdCondition?: boolean;

		/**
		 * Whether to make the files that Next.js traced as read at runtime readable through `node:fs` in the Worker.
		 *
		 * There is no file system with the files of the application on Workers. Code like
		 * `readFile(join(process.cwd(), "assets/font.ttf"))` (the way to load a font for `ImageResponse`
		 * on the Node.js runtime) only works when the file is added to the Worker.
		 *
		 * Only the files of the application with the extension of a font, an image, or a `.json`, `.md`, `.mdx`,
		 * `.txt` or `.html` file are included, up to 1 MiB per file and 5 MiB in total. The files in
		 * `node_modules` and in the build output are never included. The build logs the list of included files.
		 * Use `includeFiles` for the other files.
		 *
		 * @default true
		 */
		includeTracedFiles?: boolean;

		/**
		 * Additional files of the application to make readable through `node:fs` in the Worker.
		 *
		 * Use it for the files Next.js does not trace (i.e. their path is computed at runtime), or that
		 * are not included automatically because of their type or size, see `includeTracedFiles`.
		 *
		 * The glob patterns are relative to the application directory. The files are added to the
		 * Worker and count towards its size limit.
		 *
		 * @example ["content/**\/*.md"]
		 * @default []
		 */
		includeFiles?: string[];

		/**
		 * Disable throwing an error when the config validation fails.
		 * This is useful for overriding some of the default provided by cloudflare.
		 * **USE AT YOUR OWN RISK**
		 * @default false
		 */
		dangerousDisableConfigValidation?: boolean;

		/**
		 * Skew protection.
		 *
		 * Note: Skew Protection is experimental and might break on minor releases.
		 *
		 * @default false
		 */
		skewProtection?: {
			// Whether to enable skew protection
			enabled?: boolean;
			// Maximum number of versions to retrieve
			// @default 20
			maxNumberOfVersions?: number;
			// Maximum age of versions to retrieve in days
			// @default 7
			maxVersionAgeDays?: number;
		};
	};
}

/**
 * @param buildOpts build options from AWS
 * @returns The OpenConfig specific to cloudflare
 */
export function getOpenNextConfig(buildOpts: BuildOptions): OpenNextConfig {
	return buildOpts.config;
}

/**
 * @returns Unique deployment ID
 */
export function getDeploymentId(): string {
	return `dpl-${new Date().getTime().toString(36)}`;
}

export type { OpenNextConfig };
