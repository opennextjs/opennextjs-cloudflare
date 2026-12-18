---
"@opennextjs/cloudflare": patch
---

fix: keep `<!DOCTYPE html>` first when a page has a large `<head>` on Next.js 16.3+

On Next.js 16.3 and later, some pages started with the `noModule` polyfill script, before `<!DOCTYPE html>`. This happened for a page rendered at request time whose `<head>` is larger than the stream buffer, for example a large inline `<style>`. The browser then rendered the page in quirks mode (`document.compatMode` was `BackCompat`).

Next.js merges the chunks that React writes in a microtask, and then puts its HTML before `</head>`. On Workers, `process.nextTick` callbacks run in microtask order. So Next.js merged the chunks before React wrote the whole head. The adapter now makes Next.js merge the chunks on `setImmediate`, which runs after the microtask queue.
