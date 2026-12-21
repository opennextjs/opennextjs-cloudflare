---
"@opennextjs/cloudflare": patch
---

perf: do not wait for a timer on every `setImmediate` of a render

workerd implements `setImmediate` as a 0 ms timeout, which takes about 1 ms to fire. React and Next.js schedule their rendering work with `setImmediate`, around 9 times one after the other for a dynamic App Router page, so every server rendered page waited about 10 ms doing nothing.

`setImmediate` now yields to the event loop without going through a timer while a request is handled. The callbacks of a request still run in order, each in its own task, after the pending microtasks and I/O. One in every 128 immediates of a request still goes through the native timer, and the native implementation is used outside of a request. Apps using Cache Components keep the native implementation: their staged renders depend on the relative order of the 0 ms timers and the immediates.

On a local `wrangler dev` preview of a Next.js 16.5 app, the median response time of a dynamic page drops from 17.5 ms to 5.6 ms. Routes that do not render with React are not affected.
