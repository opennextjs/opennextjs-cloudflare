---
"@opennextjs/cloudflare": patch
---

fix: do not delay a failed revalidation of the Durable Object queue until another route's retry

With the Durable Object queue (`DOQueueHandler`), a failed revalidation was not retried at its own retry time when an alarm for another route's longer backoff was already set: it waited for that alarm. The alarm is now moved earlier when needed. The alarm also no longer retries the earliest route that is not due yet. That early retry ignored the route's backoff and counted toward `maxRetries` when it failed.
