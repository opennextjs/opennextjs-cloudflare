---
"@opennextjs/cloudflare": patch
---

chore: use the `@opennextjs/aws` pre-release with the Next.js 16.5 fixes

Keep the `fetch` and `unstable_cache` entries during an ISR revalidation with Next.js 16.5.
Next.js 16.5 moved the on-demand revalidation check to `IncrementalCache#get`, so every ISR revalidation regenerated those entries.

See <https://github.com/opennextjs/opennextjs-aws/pull/1384> and <https://github.com/opennextjs/opennextjs-aws/pull/1385>.
