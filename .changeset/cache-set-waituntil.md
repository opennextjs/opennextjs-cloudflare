---
"@opennextjs/cloudflare": patch
---

fix: keep incremental cache writes alive when they start after the response

Since `@opennextjs/aws` 4.1.6, `Cache.set` registers non-FETCH writes with the request's `pendingPromiseRunner` instead of awaiting them. Because that runner is drained once when the handler returns, writes started by background work after the response (such as upgrading a fallback shell or regenerating a stale page) were dropped silently on Cloudflare Workers. Writes are now registered with `ctx.waitUntil` when the request store provides one.
