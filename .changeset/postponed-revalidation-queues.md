---
"@opennextjs/cloudflare": patch
---

fix: count the revalidation of a PPR page as a success in the Durable Object and memory queues

Revalidating a stale page that uses Partial Prerendering (PPR) was reported as a failure: the Durable Object queue logged "The revalidation for ... cannot be done. This error should never happen." and revalidated the page again on the next request, and the memory queue logged "Revalidation failed for ...". These revalidations are now counted as successful.
