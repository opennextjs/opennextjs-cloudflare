---
"@opennextjs/cloudflare": patch
---

fix: turn off the cross-request dedupe of `"use cache"` on Workers

Since Next.js 16.3, a request that misses a `"use cache"` entry while another request is filling it waits for that fill, including its cache write. On Workers, that I/O belongs to the first request. Once the first request has ended, the I/O never settles, and the waiting requests hang ("The Workers runtime canceled this request because it detected that your Worker's code had hung") or only render the Suspense fallback.

The build now sets `skipCrossRequestDedupe` to `true` in Next.js, so each request fills the entry itself. Deduplication within a request is unchanged.
