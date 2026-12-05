---
"@opennextjs/cloudflare": patch
---

fix: run Cache Components staged renders on workerd as they run on Node.js

With `cacheComponents: true` on Next.js 16.2 and later, Next.js renders in stages and relies on the Node.js event loop between them: `process.nextTick` runs after the promise reactions that are queued, timers that expire together run in one go, and `setImmediate` callbacks run before any I/O result. workerd has none of these. As a result:

- runtime prefetches and the runtime part of documents and navigations could come back with only their fallbacks (Next.js 16.4 and later), and Next.js logged `Next.js cannot guarantee that Cache Components will run as expected due to the current runtime's implementation of setTimeout()`;
- on Next.js 16.2, a value from external I/O (a service binding, KV, D1, a database client) could end up in a runtime prefetch, and in a shell stored in the incremental cache and served to every user.

OpenNext now emulates these three behaviours on workerd without changing the compiled code of Next.js. It covers pages, runtime prefetches and GET route handlers. Code outside of a request uses the functions of workerd.

This requires the `unhandled_rejection_after_microtask_checkpoint` compatibility flag, on by default from the compatibility date `2026-03-03`, and `WeakRef` (do not set the `disable_weak_ref` flag). Without it, `opennextjs-cloudflare build` fails, and a Worker deployed with a different config answers every request with an error that names the flag. It does not serve possibly wrong cached content. Local previews require Wrangler 4.171.0 or later.

The build also fails if a future Next.js version stops grouping the timers of a render stage the way this relies on.
