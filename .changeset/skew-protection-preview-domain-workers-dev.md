---
"@opennextjs/cloudflare": patch
---

fix: accept `CF_PREVIEW_DOMAIN` with the `.workers.dev` suffix in skew protection

With `CF_PREVIEW_DOMAIN` set to `<domain>.workers.dev`, requests for older deployments were sent to `<domain>.workers.dev.workers.dev`.
