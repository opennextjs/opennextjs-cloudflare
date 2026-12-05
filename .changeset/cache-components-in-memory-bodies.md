---
"@opennextjs/cloudflare": patch
---

fix: read in-memory `Response` bodies in microtasks with Cache Components

With `cacheComponents: true` (Next.js 16.2 and later), a server component that reads the body of a cached fetch, such as `await (await fetch(url, { cache: "force-cache" })).json()` or a fetch with `next: { revalidate }`, was missing from runtime prefetches, from the runtime part of documents, and from shells produced again after `revalidateTag`. Only its `<Suspense>` fallback was sent there, and the content came later, from the request-time render. On Node.js the same page has the content in the prerender.

Next.js answers a fetch cache hit with a `Response` built from bytes that it holds in memory, and expects render code to read it within the current render stage, in microtasks. On workerd, reading any body takes a turn of the runtime, so the stage ended before the read finished. The same happened with the clones of such a response, and with reads such as `new Response(text).json()` in render code.

The `Response` class of the Worker now keeps the bytes of a body built from a string or a buffer, and `arrayBuffer()`, `bytes()`, `text()`, `json()` and `blob()` resolve from them in microtasks, as on Node.js. The body itself is unchanged: a read still marks it as used, it is still sent with its length, and other readers (a stream reader, `fetch`, bindings) read it as before. No turn of the runtime is added, so results of external I/O still stay out of the prerender.
