---
"@opennextjs/cloudflare": patch
---

fix: quote the wrangler config path when spawning wrangler

A `--config` path with spaces was split into several arguments because wrangler runs in a shell.
