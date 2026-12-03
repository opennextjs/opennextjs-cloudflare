---
"@opennextjs/cloudflare": patch
---

fix: ignore repeated `initOpenNextCloudflareForDev` calls with a warning

Calling `initOpenNextCloudflareForDev` more than once in the Next.js config file made `next dev` crash with `SQLite failed; database is locked: SQLITE_BUSY` and `The Workers runtime failed to start`. Only the first call is now used, subsequent calls log a warning and are ignored.
