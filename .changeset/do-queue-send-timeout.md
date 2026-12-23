---
"@opennextjs/cloudflare": patch
---

fix: stop waiting for a Durable Object queue that never answers

When a stale ISR page is requested, `doQueue` waits for the Durable Object to accept the revalidation. That wait had no upper bound: with `enableCacheInterception`, a Durable Object that never answered held the response, and without it, it kept the invocation open after the response. `doQueue` now gives up after 15 seconds and logs "The durable object queue did not answer within 15000ms", and the stale page is served.
