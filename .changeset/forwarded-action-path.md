---
"@opennextjs/cloudflare": patch
---

fix: run Server Actions forwarded to a dynamic route

A Server Action posted to a page that does not bundle it (i.e. called from an effect cleanup after a client navigation) is forwarded by Next to the page that does. Since 1.20.16, it failed with "Failed to find Server Action" when that page is a dynamic route (i.e. `/items/[id]/edit`). The action now runs, including for catch-all routes, routes with `dynamicParams = false` and apps with `trailingSlash: true`.

Middleware sees `_forwarded-action` in the dynamic segments of the forwarded request, where Next.js passes the route pattern (i.e. `[id]`).
