---
"@opennextjs/cloudflare": patch
---

fix: send at most 100 tags per Cloudflare cache purge request

The Cloudflare API rejects a purge request with more than 100 tags. `purgeCache({ type: "direct" })` sent every tag of a revalidation in one request, so a `revalidateTag` call that covered more than 100 tags purged nothing and the error was only logged. The tags are now sent in batches of 100, and the first failing batch ends the purge and is reported. An empty tag list now returns success without sending a request.
