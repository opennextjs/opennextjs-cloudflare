---
"@opennextjs/cloudflare": patch
---

fix: only patch `@vercel/og` in the routes bundled in the default server function

When routes were split into a separate function with the OpenNext config `functions` option, the build crashed if one of the split routes used `@vercel/og` (i.e. a colocated `opengraph-image.tsx`):

```
Error: ENOENT: no such file or directory, open '.../.open-next/server-functions/default/.next/server/app/<route>/page.js'
    at patchVercelOgLibrary
```

The OG patch read every route trace of the app, including the routes that are not copied to the default function. The traces of the routes claimed by `functions` are now excluded, so they no longer crash the build or enable `@vercel/og` in the default Worker bundle when none of its routes use it. On Windows, routes in subdirectories claimed by `functions` were also bundled in the default function, because their route keys were built with backslashes.
