---
"@opennextjs/cloudflare": patch
---

fix: do not load `functions-config-manifest.json` at runtime with Next.js 16.5

Next.js 16.5 moved the dynamic `require` of `functions-config-manifest.json` to the new `NextNodeServer#getMiddlewareConfig`, which the adapter did not patch.
Every request of an app without an edge middleware failed with a 500:

```
Error: Dynamic require of "/.next/server/functions-config-manifest.json" is not supported
```

The method is now stubbed, like `loadNodeMiddleware`. The middleware still runs, outside of the Next.js server.
