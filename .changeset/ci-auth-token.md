---
"@opennextjs/cloudflare": patch
---

fix: use `CLOUDFLARE_API_TOKEN` for R2 bucket setup and never prompt for login in CI

The R2 bucket setup ignored `CLOUDFLARE_API_TOKEN` and always ran `wrangler auth token --json`. With wrangler older than 4.152.0 its output could be empty (for example with a stricter `WRANGLER_LOG`), after which the adapter fell back to the interactive `wrangler login`, which hangs in CI.

`CLOUDFLARE_API_TOKEN` (or `CLOUDFLARE_API_KEY` and `CLOUDFLARE_EMAIL`) is now used directly. In non-interactive or CI environments, a clear error is printed instead of running `wrangler login`, and when the credentials give access to several accounts an error asks to set `CLOUDFLARE_ACCOUNT_ID` instead of prompting for a selection.
