---
"@opennextjs/cloudflare": patch
---

fix: pass Wrangler config paths as literal arguments

A space in `--config` could split the path. On Windows, the shell could also expand a folder name like `%USERNAME%`. OpenNext and Wrangler now use the same path.
