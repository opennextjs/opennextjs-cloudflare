---
"@opennextjs/cloudflare": patch
---

fix: only serve the development `/cdn-cgi/image/` handler outside production

Ensure requests handled in production do not invoke the local development `/cdn-cgi/image/` handler.
