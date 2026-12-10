---
"@opennextjs/cloudflare": patch
---

fix: shim the `next/dist/server/require-hook` import added in Next.js 16

Next.js 16 also loads its require hook as `next/dist/server/require-hook`, which the shim silently stopped matching, so the hook was bundled again and patched `Module.prototype.require` at runtime. Both imports are now shimmed, as on Next.js 15.
