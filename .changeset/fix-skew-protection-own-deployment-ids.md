---
"@opennextjs/cloudflare": patch
---

fix: serve the current version when skew protection receives a deployment id such as `constructor`

The deployment id comes from the `dpl` search parameter or the `x-deployment-id` header. Ids that match an inherited object property (`constructor`, `toString`, `__proto__`, ...) were treated as known deployments and the request failed with "version.split is not a function". They are now served the current version, like any other unknown id.
