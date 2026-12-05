---
"@opennextjs/cloudflare": patch
---

fix: read the resume data cache of a postponed state on workerd

From Next.js 16.1.5, a page with a prerendered shell (Cache Components or Partial Prerendering) was never resumed from that shell on Workers. Next.js logged `Failed to parse postponed state` with `The value of "options.maxOutputLength" is out of range. It must be >= 1 and <= 134217728. Received 524288000` and rendered the whole page again. Every `"use cache"` function of the shell ran again on each request, so one response could contain two different results of the same cached function.

Next.js decompresses the resume data cache with a limit of 5 × `experimental.maxPostponedStateSize`, 500 MiB by default, and the `node:zlib` of workerd rejects a limit above 128 MiB. OpenNext now caps that limit at 128 MiB, which is more than a Worker can hold in memory anyway.
