---
"@opennextjs/cloudflare": patch
---

fix: keep function names in the server bundle so partially prerendered pages resume

Bundling the server into one file made esbuild rename a function whose name clashed with a top-level symbol of another module. With `next/og`, whose minified Satori code declares a top-level `io`, the app router component of the prebuilt Next.js runtime (`function io(...)`) became `io2`. React compares component names when it resumes a partially prerendered page, so every page with a dynamic hole logged "Expected the resume to render <io> in this slot but instead it rendered <io2>", and its dynamic content fell back to client rendering (React error #419 in the browser).

The server bundle now uses esbuild's `keepNames`, which keeps the original names.
