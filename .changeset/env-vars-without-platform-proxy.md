---
"@opennextjs/cloudflare": patch
---

fix: read the CLI env vars from the wrangler config instead of starting the platform proxy

`deploy`, `upload`, `preview` and `populateCache` used wrangler's `getPlatformProxy` only to read the `vars` of the wrangler config and the `.dev.vars` file. Starting the proxy instantiates every binding locally, so a project with a Hyperdrive binding and no local connection string failed before populating the cache with:

```
UserError: When developing locally, you should use a local Postgres connection string to emulate Hyperdrive functionality. Please setup Postgres locally and set the value of the 'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE' variable or "HYPERDRIVE"'s "localConnectionString" to the Postgres connection string.
```

(`WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>` with older wrangler versions.)

The variables are now read with wrangler's `unstable_getVarsForDev`, without instantiating any binding. The resolved values are unchanged: `process.env`, overridden by the string `vars` of the wrangler config and `.dev.vars.<env>`/`.dev.vars`, then completed by the `.env*` files.
