---
"@opennextjs/cloudflare": patch
---

fix: clear the revalidation timeout of the Durable Object queue when the revalidation ends

The Durable Object queue (`DOQueueHandler`) aborted each revalidation with `AbortSignal.timeout(revalidationTimeout)`. That timer can not be cleared, and a pending timer keeps a Durable Object in memory and billed for duration until it fires. So every revalidation kept the queue billed for the whole timeout (10 seconds by default, `NEXT_CACHE_DO_QUEUE_REVALIDATION_TIMEOUT_MS`), however quickly the page was regenerated. The timer is now cleared when the revalidation ends. A revalidation that does not answer is still aborted after the timeout and retried.
