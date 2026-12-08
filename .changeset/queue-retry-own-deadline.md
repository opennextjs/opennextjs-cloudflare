---
"@opennextjs/cloudflare": patch
---

fix: do not delay a failed revalidation of the Durable Object queue until another route's retry

With the Durable Object queue (`DOQueueHandler`), a failed revalidation was not retried at its own retry time when an alarm for another route's longer backoff was already set: it waited for that alarm. The alarm is now moved earlier when needed, and an overdue route (one that becomes due while the alarm retries other routes, or one restored after a restart) is retried right away instead of waiting an extra retry interval. The alarm also no longer retries the earliest route that is not due yet. That early retry ignored the route's backoff and counted toward `maxRetries` when it failed.
