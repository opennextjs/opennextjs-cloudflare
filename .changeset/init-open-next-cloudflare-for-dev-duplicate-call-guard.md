---
"@opennextjs/cloudflare": patch
---

fix: throw a clear error when `initOpenNextCloudflareForDev` is called more than once

Calling `initOpenNextCloudflareForDev` twice in the same process made the Workers runtime fail to start with an obscure workerd `SQLITE_BUSY` error. The second call now throws an error that names the function and points at the Next.js config file.
