---
"@opennextjs/cloudflare": patch
---

fix: serve the current version when skew protection receives a deployment id such as `constructor`

Requests with a deployment id such as `constructor` or `toString` failed with "TypeError: version.split is not a function" instead of being served the current version.
