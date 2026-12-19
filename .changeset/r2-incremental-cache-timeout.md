---
"@opennextjs/cloudflare": patch
---

fix: time out R2 incremental cache operations that never settle

An R2 `get`, `put` or `delete` that was accepted but never answered held the request open with no upper bound. Each operation now gives up after 10 seconds, logging "Failed to get from cache" (or set/delete), and a `get` that times out is treated as a cache miss. The timeout can be changed with the `NEXT_INC_CACHE_R2_TIMEOUT_MS` environment variable.
