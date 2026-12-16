---
"@opennextjs/cloudflare": patch
---

chore: bump `@opennextjs/aws` to 4.3.1

See details at <https://github.com/opennextjs/opennextjs-aws/releases/tag/v4.3.1>

- With `trailingSlash`, route a data request (`/_next/data/<buildId>/<path>.json`) with the pathname of its route, including the trailing slash, so the middleware sees the same pathname as for the page. Redirect a path whose last segment looks like a file to remove its trailing slash (`/docs/v1.2/` → `/docs/v1.2`), as Next.js does.
- Keep a private `Cache-Control` (`private`, `no-store`, `no-cache`) set by a page or route over the middleware and `next.config` headers, so a per-user response is not cached by a CDN.
- With `i18n`, route a path without a locale with the default locale instead of the visitor's preferred locale, as Next.js does. The preferred locale is only used to redirect `/`.
- Decode the percent-encoded unreserved characters of the pathname (`A-Z a-z 0-9 - . _ ~`) before routing, so a middleware check on `/docs/secret` also applies to `/docs/s%65cret`. The middleware now sees the decoded pathname (`request.nextUrl.pathname` is `/docs/secret`), and an encoded spelling of a static path selects that route (`/%61bout` serves `/about`).
- Respect `headersAndCookiesPriority` on cache-interception results.
- Render the app's 404 page for a Pages Router `notFound: true` result instead of a bare `This page could not be found` body.
