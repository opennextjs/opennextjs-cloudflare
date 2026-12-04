---
"@opennextjs/cloudflare": patch
---

chore: bump `@opennextjs/aws` to 4.2.2

See details at <https://github.com/opennextjs/opennextjs-aws/releases/tag/v4.2.2>

- Match `redirects` and `headers` case-insensitively.
- Serve the 404 page for the paths that a `fallback: false` route does not prerender with a `basePath`.
- Run Server Actions forwarded to a dynamic route.
- Keep the `use cache`, `fetch` and `unstable_cache` entries during an ISR revalidation (including with Next.js 16.5).
