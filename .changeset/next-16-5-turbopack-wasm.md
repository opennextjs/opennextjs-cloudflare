---
"@opennextjs/cloudflare": patch
---

fix: patch the Turbopack wasm helpers that Next.js 16.5 emits in the chunks

Next.js 16.5 emits the wasm helpers (`compileModule` and `instantiate`) as anonymous function expressions instead of function declarations.
The patch silently stopped matching, so apps loading wasm with Turbopack (e.g. Prisma 7) failed at runtime with:

```
TypeError: WebAssembly.compileStreaming is not a function
```

The patch now replaces the body of the helpers, whatever form they are emitted in.
