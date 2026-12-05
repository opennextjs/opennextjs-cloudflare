---
"@opennextjs/cloudflare": patch
---

fix: find build-time fetch cache entries in R2, KV, and static assets incremental caches

`getCacheAssets` prefixed build-time fetch cache keys with a leading `/`, whereas Next.js queries the incremental cache using the bare file name. Because `computeCacheKey` hashes the key, build-time fetch entries were uploaded under a hash the Worker never requested. Fetch cache assets are now keyed without a leading slash so the runtime finds them.
