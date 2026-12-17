---
"@opennextjs/cloudflare": patch
---

fix: reduce the Worker size of apps with many route handlers

Each route handler used to add a copy of the app's client components list to the Worker, so apps with many API routes and client components could approach the Worker size limit. The size added per route handler is now much smaller.
