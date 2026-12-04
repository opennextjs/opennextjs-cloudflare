---
"@opennextjs/cloudflare": patch
---

fix: keep the `fetch` and `unstable_cache` entries during an ISR revalidation with Next.js 16.5

Next.js 16.5 moved the on-demand revalidation check from the `fetch` and `unstable_cache` call sites to `IncrementalCache#get`, so every ISR revalidation regenerated those entries.
The `patchIncrementalCacheForISR` patch from `@opennextjs/aws` 4.2.2 is now applied to the server bundle.

See <https://github.com/opennextjs/opennextjs-aws/pull/1384> and <https://github.com/opennextjs/opennextjs-aws/pull/1385>.
