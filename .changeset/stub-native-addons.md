---
"@opennextjs/cloudflare": patch
---

fix: support packages with optional native addons

The build failed when the app used a package loading a Node.js native addon, e.g. `ssh2` (through `cpu-features`), even when the addon is optional. The error was `No loader is configured for ".node" files`, or `Could not resolve "../build/Release/cpufeatures.node"` when the addon was not built (e.g. pnpm skipping the install scripts).

Native addons can not run on Workers. They are now replaced with a module throwing a `MODULE_NOT_FOUND` error, so packages treating the addon as optional work as if it was not installed. A warning lists each stubbed addon during the build: packages that require the addon fail at runtime.
