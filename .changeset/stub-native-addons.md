---
"@opennextjs/cloudflare": patch
---

fix: stub `.node` native addons instead of failing the build

The build failed with `No loader is configured for ".node" files` when the app used a package loading a Node.js native addon, i.e. `ssh2` (through `cpu-features`), even when the addon is optional.

Native addons can not run on Workers. They are now replaced with a module throwing a `MODULE_NOT_FOUND` error, so packages treating the addon as optional work as if it was not installed. A warning lists each stubbed addon during the build: packages that require the addon fail at runtime.
