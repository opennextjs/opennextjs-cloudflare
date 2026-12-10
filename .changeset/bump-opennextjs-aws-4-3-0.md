---
"@opennextjs/cloudflare": minor
---

chore: bump `@opennextjs/aws` to 4.3.0

See details at <https://github.com/opennextjs/opennextjs-aws/releases/tag/v4.3.0>

- Cache the 404 of a Pages Router `getStaticProps` returning `notFound: true`. Return `revalidate` with `notFound: true` so that a path created later stops being a 404, or set `cachePagesNotFound: false` in `open-next.config.ts` to keep the previous behavior. Custom incremental caches that inspect the entry `type` must handle the new `"notFound"` type.
- Apply every matching `afterFiles` and `fallback` rewrite, like Next.js.
- Revalidate stale PPR pages in the background.
- Keep the status code of a middleware `NextResponse.next()` response, and redirect when it has a redirect status and a `location` header.
- Require the preview mode id to treat a request as an ISR revalidation.
- Ignore a malformed `Accept-Language` header instead of failing the request.
