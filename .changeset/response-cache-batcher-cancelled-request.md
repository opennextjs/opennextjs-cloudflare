---
"@opennextjs/cloudflare": patch
---

fix: stop a cancelled request from breaking a page until the isolate is recycled

Next.js's `ResponseCache` shares a pending render between all the requests for the same page in an isolate. On Workers, the render belongs to the request that started it. When the runtime cancels that request before the render settles (for example after a hang), the shared render can never settle and is never removed: every later request for the page in that isolate fails within milliseconds with "This promise was created by a request that has since ended, so it can never settle", or is served a stale entry forever, until the isolate is recycled.

A new code patch stops the `ResponseCache` batchers from sharing pending renders across requests, so each request renders the page itself. This affects every supported Next.js version (15.5 and 16).

Trade-off: when several requests for the same uncached or stale page overlap in one isolate, each one now renders it (and writes it to the incremental cache), as Next.js already does across isolates. Stale-while-revalidate is unchanged: a stale entry is still returned right away while the page is revalidated in the background.
