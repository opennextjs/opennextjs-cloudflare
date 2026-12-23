---
"@opennextjs/cloudflare": patch
---

fix: use `https` URLs with the Cache API so that the regional caches work with "Always Use HTTPS"

On a zone with "Always Use HTTPS" enabled, Cloudflare answers Cache API calls for `http` URLs with a 301.
`cache.put()` does not store anything and `cache.match()` always misses, without any error.

The regional cache (`withRegionalCache`), the regional cache of the sharded Durable Object tag cache, and the queue cache used `http` URLs, so they silently had no effect on these zones.
