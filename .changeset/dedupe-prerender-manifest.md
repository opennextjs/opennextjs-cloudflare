---
"@opennextjs/cloudflare": patch
---

perf: reduce the Worker size and memory usage of apps with many prerendered routes

The prerender manifest was included three times in the Worker, so apps with thousands of prerendered routes could use tens of MB of extra memory. It is now emitted once and shared across the middleware, server handler, and Next.js manifest loader.
