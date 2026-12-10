---
"@opennextjs/cloudflare": patch
---

fix: count a postponed (PPR) revalidation as a success in the Durable Object and memory queues

A revalidation of a route with a postponed part returns `x-nextjs-postponed: 1` without `x-nextjs-cache`. The queues now count it as a success when the server also set `x-opennext-revalidated: 1`, which `@opennextjs/aws` sets from the release after 4.2.2. Until the adapter depends on that release, these responses keep failing as before.
