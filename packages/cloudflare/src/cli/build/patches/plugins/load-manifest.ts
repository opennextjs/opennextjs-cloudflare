/**
 * Inline the manifests read by `loadManifest` and `evalManifest` from `load-manifest.js`
 *
 * They rely on `readFileSync` that is not supported by workerd.
 * - `loadManifest` reads are replaced with `readInlinedManifest`, keeping the Next.js cache logic
 * - `evalManifest` is replaced with an implementation returning the inlined client reference manifests
 */

import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";

import { type Edit, Lang, parse, type SgNode } from "@ast-grep/napi";
import { type BuildOptions, getPackagePath } from "@opennextjs/aws/build/helper.js";
import { applyRule, patchCode, type RuleConfig } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import type { ContentUpdater, Plugin } from "@opennextjs/aws/plugins/content-updater.js";
import { getCrossPlatformPathRegex } from "@opennextjs/aws/utils/regex.js";
import { glob } from "glob";

import { normalizePath } from "../../../utils/normalize-path.js";

export function inlineLoadManifest(
	updater: ContentUpdater,
	buildOpts: BuildOptions,
	prerenderManifestImport?: string
): Plugin {
	return updater.updateContent("inline-load-manifest", [
		{
			filter: getCrossPlatformPathRegex(String.raw`/next/dist/server/load-manifest(\.external)?\.js$`, {
				escape: false,
			}),
			contentFilter: /function loadManifest\(/,
			callback: async ({ contents, path }) => {
				const initialRoot = parse(Lang.JavaScript, contents).root();
				const params = prerenderManifestImport ? getLoadManifestParamNames(initialRoot) : undefined;
				const canUseSharedPrerenderManifest =
					Boolean(params) && applyRule(parseInlinedManifestRule, initialRoot).edits.length > 0;

				const { code: readInlinedManifestCode, usesSharedPrerenderManifest } =
					await getReadInlinedManifestCode(
						buildOpts,
						canUseSharedPrerenderManifest ? prerenderManifestImport : undefined
					);

				if (usesSharedPrerenderManifest && params) {
					contents = patchCode(
						contents,
						createInlineManifestReadRule(params.shouldCacheParam, params.skipParseParam)
					);
					contents = patchCode(contents, parseInlinedManifestRule);
				} else {
					contents = patchCode(contents, inlineManifestReadRule);
				}
				contents = await patchCode(contents, await getEvalManifestRule(buildOpts));
				const root = parse(Lang.JavaScript, contents).root();
				if (applyRule(remainingFileReadRule, root).matches.length > 0) {
					throw new Error(`Failed to inline the manifest reads in ${path}`);
				}
				const sharedImport = usesSharedPrerenderManifest
					? `import { PrerenderManifest as __openNextPrerenderManifest } from ${JSON.stringify(prerenderManifestImport)};\n`
					: "";
				return `${sharedImport}${contents}\n${readInlinedManifestCode}`;
			},
		},
	]);
}

/**
 * Match any remaining `readFileSync` reference.
 *
 * Used after patching to check that every manifest read has been inlined.
 * Matches both bare identifiers (`readFileSync`) and property accesses
 * (`fs.readFileSync`, `(0, _fs.readFileSync)`) because `readFileSync` is not
 * supported by workerd and would throw at runtime.
 */
const remainingFileReadRule: RuleConfig = {
	rule: {
		regex: "^readFileSync$",
		any: [{ kind: "identifier" }, { kind: "property_identifier" }],
	},
};

/**
 * Replace the `readFileSync` calls in `loadManifest` with `readInlinedManifest`.
 *
 * Matches the transpiled `(0, fs.readFileSync)(path, encoding)` calls located
 * anywhere inside the `loadManifest` function and replaces them with
 * `readInlinedManifest(path)` (or passes the extracted `shouldCache` and `skipParse`
 * parameter identifiers when sharing `PrerenderManifest`).
 */
export function createInlineManifestReadRule(shouldCacheParam?: string, skipParseParam?: string): RuleConfig {
	const extraArgs = shouldCacheParam && skipParseParam ? `, ${shouldCacheParam}, ${skipParseParam}` : "";
	return {
		rule: {
			pattern: "(0, $_FS.readFileSync)($PATH, $_ENCODING)",
			inside: {
				kind: "function_declaration",
				has: { field: "name", regex: "^loadManifest$" },
				stopBy: "end",
			},
		},
		fix: `readInlinedManifest($PATH${extraArgs})`,
	};
}

export const inlineManifestReadRule: RuleConfig = createInlineManifestReadRule();

/**
 * Extracts the parameter names at positions 1 (`shouldCache`) and 3 (`skipParse`) from
 * `function loadManifest(path, shouldCache = true, cache = sharedCache, skipParse = false, ...)`.
 *
 * Extracting from the AST avoids hard-coding Next.js's local parameter names.
 */
export function getLoadManifestParamNames(
	root: SgNode
): { shouldCacheParam: string; skipParseParam: string } | undefined {
	const fnNode = root.find({
		rule: {
			kind: "function_declaration",
			has: { field: "name", regex: "^loadManifest$" },
		},
	});
	const paramsNode = fnNode?.field("parameters");
	if (!paramsNode) {
		return undefined;
	}
	const paramNames = paramsNode
		.children()
		.filter((child) => child.isNamed())
		.map((child) => {
			const kind = child.kind();
			if (kind === "identifier") {
				return child.text();
			}
			if (kind === "assignment_pattern") {
				const left = child.field("left");
				return left?.kind() === "identifier" ? left.text() : undefined;
			}
			if (kind === "required_parameter" || kind === "optional_parameter") {
				const pattern = child.field("pattern");
				return pattern?.kind() === "identifier" ? pattern.text() : undefined;
			}
			return undefined;
		});
	const shouldCacheParam = paramNames[1];
	const skipParseParam = paramNames[3];
	if (!shouldCacheParam || !skipParseParam) {
		return undefined;
	}
	return { shouldCacheParam, skipParseParam };
}

/**
 * Guard `JSON.parse(manifest)` inside `loadManifest` so pre-parsed shared manifests
 * (such as `PrerenderManifest`) bypass re-parsing while string manifests keep parsing as before.
 */
export const parseInlinedManifestRule: RuleConfig = {
	rule: {
		pattern: "JSON.parse($MANIFEST)",
		inside: {
			kind: "function_declaration",
			has: { field: "name", regex: "^loadManifest$" },
			stopBy: "end",
		},
	},
	fix: '(typeof $MANIFEST === "string" ? JSON.parse($MANIFEST) : $MANIFEST)',
};

/**
 * Generate the code of the `readInlinedManifest` function.
 *
 * The manifests (`*-manifest.json`, `required-server-files.json`, `prefetch-hints.json`
 * and `server/preview-props.json`) found in the `.next` directory of the build output
 * are inlined as strings in `readInlinedManifest`, which returns the content matching
 * the requested path. When `prerenderManifestImport` is provided, `/prerender-manifest.json`
 * is served from the shared `PrerenderManifest` module instead of being inlined again.
 * `.next/BUILD_ID` is resolved from `process.env.NEXT_BUILD_ID`, known optional manifests
 * resolve to `"{}"`, and any other path throws.
 *
 * @param buildOpts The build options.
 * @param prerenderManifestImport Optional import specifier of the shared `PrerenderManifest` module.
 * @returns The generated `readInlinedManifest` code and whether it references the shared manifest.
 * @throws If a manifest can not be read or does not contain valid JSON.
 */
async function getReadInlinedManifestCode(
	buildOpts: BuildOptions,
	prerenderManifestImport?: string
): Promise<{ code: string; usesSharedPrerenderManifest: boolean }> {
	const { outputDir } = buildOpts;

	const baseDir = join(outputDir, "server-functions/default", getPackagePath(buildOpts));
	const dotNextDir = join(baseDir, ".next");

	// Manifests to inline:
	// - `*-manifest.json`
	// - `required-server-files.json`
	// - `prefetch-hints.json` (Next 16.2+)
	// - `server/preview-props.json` (Next 16.4+)
	const manifests = await glob(
		[
			join(dotNextDir, "**/{*-manifest,required-server-files,prefetch-hints}.json"),
			join(dotNextDir, "server/preview-props.json"),
		],
		{
			windowsPathsNoEscape: true,
			nodir: true,
		}
	);

	let usesSharedPrerenderManifest = false;

	const returnManifests = (
		await Promise.all(
			manifests.map(async (manifest) => {
				const manifestRelPath = normalizePath("/" + relative(dotNextDir, manifest));
				if (prerenderManifestImport && manifestRelPath === "/prerender-manifest.json") {
					usesSharedPrerenderManifest = true;
					return `
if (path.endsWith("/prerender-manifest.json")) {
  if (skipParse) {
    return JSON.stringify(__openNextPrerenderManifest);
  }
  return shouldCache ? __openNextPrerenderManifest : structuredClone(__openNextPrerenderManifest);
}`;
				}
				return `
if (path.endsWith("${manifestRelPath}")) {
  return ${await readManifestAsStringLiteral(manifest)};
}`;
			})
		)
	).join("\n");

	return {
		usesSharedPrerenderManifest,
		code: `
function readInlinedManifest(path${usesSharedPrerenderManifest ? ", shouldCache, skipParse" : ""}) {
  path = path.replaceAll(${JSON.stringify(sep)}, ${JSON.stringify(posix.sep)});
  if (path.endsWith(".next/BUILD_ID")) {
    return process.env.NEXT_BUILD_ID;
  }
  ${returnManifests}
  // Known optional manifests \u2014 Next.js loads these with handleMissing: true
  // (see vercel/next.js packages/next/src/server/route-modules/route-module.ts).
  // Return an empty manifest (parsed by loadManifest) to match Next.js behaviour
  // instead of crashing the worker.
  // Note: Some manifest constants in Next.js omit the .json extension
  // (e.g. SUBRESOURCE_INTEGRITY_MANIFEST, DYNAMIC_CSS_MANIFEST), so we
  // strip .json before matching to handle both forms.
  {
    const p = path.replace(/\\.json$/, "");
    if (p.endsWith("react-loadable-manifest") ||
        p.endsWith("subresource-integrity-manifest") ||
        p.endsWith("server-reference-manifest") ||
        p.endsWith("dynamic-css-manifest") ||
        p.endsWith("fallback-build-manifest") ||
        p.endsWith("prefetch-hints")) {
      return "{}";
    }
  }
  throw new Error(\`Unexpected loadManifest(\${path}) call!\`);
}`,
	};
}

/**
 * Read a JSON manifest and return its minified content as a JS string literal.
 *
 * The manifest is parsed and re-serialized without whitespace to reduce its size,
 * then serialized again so that it can be inlined in generated code as a string
 * (`readInlinedManifest` replaces `readFileSync`, so it must return the file content
 * as text, not the parsed object).
 *
 * An invalid manifest fails the build rather than being inlined as-is, which would
 * only throw at runtime when Next.js parses it.
 *
 * @param path Path to the JSON manifest.
 * @returns The minified manifest content as a quoted and escaped JS string literal.
 * @throws If the file can not be read.
 * @throws If the file does not contain valid JSON.
 */
async function readManifestAsStringLiteral(path: string): Promise<string> {
	const manifestText = await readFile(path, "utf-8");
	let manifestJson: unknown;
	try {
		manifestJson = JSON.parse(manifestText);
	} catch (error) {
		throw new Error(`Failed to parse the manifest ${path}`, { cause: error });
	}
	return JSON.stringify(JSON.stringify(manifestJson, null, 0));
}

/**
 * Create a rule that replaces `evalManifest` with inlined client reference manifests.
 *
 * `evalManifest` reads and evaluates the `*_client-reference-manifest.js` files at
 * runtime, which is not supported by workerd. The replacement returns the
 * `__RSC_MANIFEST` entry for the requested path.
 *
 * Manifest contents (pages, route handlers, ...) are inlined, with eligible large
 * values lifted into top-level variables so identical values can share a declaration
 * (see `factorManifestValues` and `factorObjectValues`). Every manifest lists the
 * client modules of the whole app, so without factoring the Worker size would grow
 * with (number of routes) x (number of client modules).
 *
 * Paths are matched longest first to avoid suffix collisions. A missing
 * client reference manifest resolves to an empty `__RSC_MANIFEST` (it is optional
 * for static metadata routes) and any other path throws.
 *
 * @param buildOpts The build options.
 * @returns The rule replacing `evalManifest` and declaring the factored variables.
 * @throws If a manifest can not be read.
 */
export async function getEvalManifestRule(buildOpts: BuildOptions): Promise<RuleConfig> {
	const { outputDir } = buildOpts;

	const baseDir = join(outputDir, "server-functions/default", getPackagePath(buildOpts), ".next");
	const appDir = join(baseDir, "server/app");
	const manifestPaths = await glob(join(baseDir, "**/*_client-reference-manifest.js"), {
		windowsPathsNoEscape: true,
		nodir: true,
	});

	// Map of factored large objects by variable name.
	const factoredObjects = new Map<string, FactoredObject>();
	// Map of manifest path -> factored manifest content
	const factoredManifest = new Map<string, string>();
	// Shared map of short hash prefix -> full SHA1 hash, used for collision resolution.
	const prefixMap = new Map<string, string>();

	for (const path of manifestPaths) {
		// Client reference manifests could contain large repeated values.
		// Factor out large values into separate variables to reduce the overall size of the generated code.
		const manifest = await readFile(path, "utf-8");
		factoredManifest.set(path, factorManifestValues(manifest, factoredObjects, prefixMap));
	}

	// Map of factored values in an object
	const factoredValues = new Map<string, string>();

	factorObjectValues(factoredObjects, factoredValues, prefixMap);

	// Declare shared chunks and CSS strings before the objects that reference them.
	const factoredValueCode = [...factoredValues.entries()]
		.map(([name, val]) => `const ${name} = ${val};`)
		.join("\n");

	const factoredObjectCode = [...factoredObjects.entries()]
		.map(([varName, { source }]) => `const ${varName} = ${source};`)
		.join("\n");

	const returnManifests = manifestPaths
		// Sort by path length descending so longer (more specific) paths match first,
		// preventing suffix collisions in the `.endsWith()` chain (see #1156).
		.toSorted((a, b) => b.length - a.length)
		.map((path) => {
			const manifest = factoredManifest.get(path)!;
			const endsWith = normalizePath(relative(baseDir, path));
			const key = normalizePath("/" + relative(appDir, path)).replace("_client-reference-manifest.js", "");
			return `
if ($PATH.endsWith("${endsWith}")) {
  ${manifest}
  return {
    __RSC_MANIFEST: {
    "${key}": globalThis.__RSC_MANIFEST["${key}"],
    },
  };
}`;
		})
		.join("\n");

	return {
		rule: {
			pattern: `
function evalManifest($PATH, $$$ARGS) {
  $$$_
}`,
		},
		fix: `
${factoredValueCode}
${factoredObjectCode}

function evalManifest($PATH, $$$ARGS) {
  $PATH = $PATH.replaceAll(${JSON.stringify(sep)}, ${JSON.stringify(posix.sep)});
  ${returnManifests}
  // client-reference-manifest is optional for static metadata routes
  // (see vercel/next.js route-module.ts, loaded with handleMissing: true)
  if ($PATH.endsWith("_client-reference-manifest.js")) {
    return { __RSC_MANIFEST: {} };
  }
  throw new Error(\`Unexpected evalManifest(\${$PATH}) call!\`);
}`,
	};
}

/**
 * A manifest section lifted into a shared variable.
 */
export type FactoredObject = {
	/** JavaScript source for the shared value, updated when nested values are factored out. */
	source: string;
	/** Whether at least one reference came from `entryCSSFiles`, making it eligible for inline CSS deduplication. */
	isEntryCssFiles: boolean;
};

/**
 * Top-level client reference manifest keys eligible for factoring.
 */
const factoredManifestKeys = [
	"clientModules",
	"ssrModuleMapping",
	"edgeSSRModuleMapping",
	"rscModuleMapping",
	"edgeRscModuleMapping",
	"entryCSSFiles",
	"entryJSFiles",
];

/**
 * Match the object assigned to a client reference manifest entry.
 */
const manifestObjectRule: RuleConfig = {
	rule: {
		kind: "object",
		inside: { field: "right", pattern: "globalThis.__RSC_MANIFEST[$$$_] = { $$$ }" },
	},
};

/**
 * Lift eligible large top-level sections from a client reference manifest.
 *
 * Sections listed in `factoredManifestKeys` are lifted when their source text is
 * longer than 30 characters, even if they occur only once. Identical section
 * source reuses the same variable across manifests.
 *
 * @param manifest The manifest code.
 * @param values Map of variable names to factored objects and their CSS-section metadata.
 * @param prefixMap Map of short hash prefix → full hash, updated in place for
 *   collision resolution across calls.
 * @returns The manifest code with large values factored out.
 */
export function factorManifestValues(
	manifest: string,
	values: Map<string, FactoredObject>,
	prefixMap: Map<string, string>
): string {
	const root = parse(Lang.JavaScript, manifest).root();
	const [object] = applyRule(manifestObjectRule, root, { once: true }).matches;
	if (!object) return manifest;

	const edits: Edit[] = [];
	const seenKeys = new Set<string>();
	for (const pair of object.children()) {
		if (pair.kind() !== "pair") continue;
		const keyNode = pair.field("key");
		if (!keyNode) continue;
		const text = keyNode.text();
		const key = keyNode.kind() === "string" ? text.slice(1, -1) : text;
		if (!factoredManifestKeys.includes(key) || seenKeys.has(key)) continue;
		seenKeys.add(key);

		const source = pair.field("value")?.text();
		if (!source || source.length <= 30) continue;

		const varName = getOrCreateVarName(source, prefixMap);
		values.set(varName, {
			source,
			isEntryCssFiles: key === "entryCSSFiles" || values.get(varName)?.isEntryCssFiles === true,
		});
		edits.push(pair.replace(`${JSON.stringify(key)}: ${varName}`));
	}

	return edits.length > 0 ? root.commitEdits(edits) : manifest;
}

const chunksArrayRule: RuleConfig = {
	rule: {
		kind: "pair",
		all: [
			{ has: { field: "key", pattern: '"chunks"' } },
			{ has: { field: "value", kind: "array", pattern: "$VALUE" } },
		],
	},
};

const inlineCssContentRule: RuleConfig = {
	rule: {
		kind: "pair",
		all: [
			{ has: { field: "key", pattern: '"content"' } },
			{ has: { field: "value", kind: "string", pattern: "$VALUE" } },
		],
		inside: {
			kind: "object",
			has: {
				kind: "pair",
				all: [{ has: { field: "key", pattern: '"inlined"' } }, { has: { field: "value", pattern: "true" } }],
			},
		},
	},
};

/**
 * Lift large chunks arrays and inline CSS strings into shared variables.
 *
 * Parse each object once. Lift matching values longer than 30 characters even
 * if they occur only once, and reuse the same variable for identical source.
 *
 * @param objects The distinct emitted objects, whose source is rewritten in place.
 * @param sharedVars Map to accumulate shared variable declarations.
 * @param prefixMap Map of short hash prefix → full hash, updated in place for collision resolution.
 * @returns Nothing; updates the object sources and shared variable maps in place.
 */
export function factorObjectValues(
	objects: ReadonlyMap<string, FactoredObject>,
	sharedVars: Map<string, string>,
	prefixMap: Map<string, string>
): void {
	for (const object of objects.values()) {
		const root = parse(Lang.JavaScript, object.source).root();
		const rules = object.isEntryCssFiles ? [chunksArrayRule, inlineCssContentRule] : [chunksArrayRule];
		const edits: Edit[] = [];
		for (const rule of rules) {
			for (const match of applyRule(rule, root).matches) {
				const value = match.getMatch("VALUE");
				if (!value) continue;
				const source = value.text();
				if (source.length <= 30) continue;

				const varName = getOrCreateVarName(source, prefixMap);
				sharedVars.set(varName, source);
				edits.push(value.replace(varName));
			}
		}
		if (edits.length > 0) object.source = root.commitEdits(edits);
	}
}

/** Minimum number of hex characters used for short hash prefixes. */
const MIN_PREFIX_LENGTH = 3;

/**
 * Get or create a short variable name for a value, resolving collisions.
 *
 * Computes a SHA1 hash of the value, then finds the shortest unique prefix
 * (minimum {@link MIN_PREFIX_LENGTH} hex chars). When a new hash collides with
 * an existing prefix, the new entry is given a longer prefix — existing entries
 * are never renamed.
 *
 * This allows saving space in the generated code (A full SHA1 is 40 hex chars) because
 * identifiers are not minimized by the Open Next build process.
 *
 * @param value The value to hash.
 * @param prefixMap Map of short prefix → full hash, updated in place.
 * @returns The variable name (`v<shortPrefix>`).
 */
export function getOrCreateVarName(value: string, prefixMap: Map<string, string>): string {
	const sha1 = crypto.createHash("sha1").update(value).digest("hex");

	// Find the shortest prefix (>= MIN_PREFIX_LENGTH) that doesn't collide
	// with any existing prefix. Only the new entry is lengthened.
	for (let len = MIN_PREFIX_LENGTH; len <= sha1.length; len++) {
		const candidate = sha1.slice(0, len);
		const existing = prefixMap.get(candidate);
		if (existing === undefined) {
			prefixMap.set(candidate, sha1);
			return `v${candidate}`;
		}
		if (existing === sha1) {
			// Same content seen again — reuse the existing variable.
			return `v${candidate}`;
		}
		// A different hash occupies this exact prefix — lengthen and retry.
	}

	// Unreachable: two different SHA1 hashes always diverge before 40 chars.
	throw new Error("Failed to find a unique prefix");
}
