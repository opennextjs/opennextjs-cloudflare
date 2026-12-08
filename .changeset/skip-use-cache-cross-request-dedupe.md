---
"@opennextjs/cloudflare": patch
---

fix: prevent concurrent `"use cache"` requests from hanging on Next.js 16.3+

Since Next.js 16.3, a request that misses a `"use cache"` entry while another request is filling it waits for that fill, including its cache write. On Workers, that I/O belongs to the first request: once the first request ends, the waiting requests can hang ("The Workers runtime canceled this request because it detected that your Worker's code had hung" / "This promise was created by a request that has since ended") or only render the Suspense fallback.

Requests no longer wait on each other: when several requests miss the same entry at the same time, each one now runs the cached function and writes the entry, as before Next.js 16.3. Deduplication within a single request is unchanged.
