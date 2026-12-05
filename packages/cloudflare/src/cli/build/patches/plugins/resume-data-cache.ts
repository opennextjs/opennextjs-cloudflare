// workerd's `node:zlib` caps `maxOutputLength` at 128 MiB; Next.js >= 16.1.5 defaults to 500 MiB.
import { patchCode } from "@opennextjs/aws/build/patch/astCodePatcher.js";
import type { CodePatcher } from "@opennextjs/aws/build/patch/codePatcher.js";
import { getCrossPlatformPathRegex } from "@opennextjs/aws/utils/regex.js";

export const WORKERD_MAX_OUTPUT_LENGTH = 128 * 1024 * 1024;

export const rule = `
rule:
  pattern:
    context: "({ maxOutputLength: $SIZE })"
    selector: pair
  not:
    has:
      field: value
      pattern: Math.min($$$)
  inside:
    kind: object
    inside:
      kind: arguments
      has:
        pattern: Buffer.from($$$)
fix: "maxOutputLength: Math.min($SIZE, ${WORKERD_MAX_OUTPUT_LENGTH})"
`;

export const patchResumeDataCache: CodePatcher = {
	name: "patch-resume-data-cache",
	patches: [
		{
			// The limit appeared in 16.1.5. The range is wider so that a backport is patched too:
			// `contentFilter` skips the files that do not pass a limit.
			versions: ">=15.0.0",
			pathFilter: getCrossPlatformPathRegex(
				String.raw`(server/resume-data-cache/resume-data-cache\.js|next-server/app-page[\w-]*\.runtime\.prod\.js)$`,
				{ escape: false }
			),
			contentFilter: /maxOutputLength/,
			patchCode: async ({ code }) => patchCode(code, rule),
		},
	],
};
