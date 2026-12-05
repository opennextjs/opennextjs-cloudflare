---
"@opennextjs/cloudflare": patch
---

fix: regenerate Cache Components pages with a postponed shell once they are stale

With Cache Components on Next.js 16.2 and later, a page with a prerendered shell and dynamic holes was never produced again in the background once its shell was stale, for example after `revalidateTag(tag, "max")`. Every later request was served the old shell, with no error. Route handlers and fully static pages were not affected.

OpenNext revalidates a page when its response carries `x-nextjs-cache: STALE`, and the revalidation queue waits for `x-nextjs-cache: REVALIDATED`. Next.js leaves that header out of documents with a postponed state, so the revalidation was never sent. OpenNext now sets `x-nextjs-cache` on those documents too. `x-nextjs-prerender` is unchanged, and the documents keep `Cache-Control: private, no-cache, no-store`.

This only applies where OpenNext installs its event loop for Cache Components, which keeps request-time data out of the regenerated shell. Pages with Partial Prerendering on earlier Next.js versions are still not regenerated.
