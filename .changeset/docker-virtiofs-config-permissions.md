---
"@opennextjs/cloudflare": patch
---

fix: make the compiled OpenNext config readable when building on Docker Desktop for Mac

Building inside a container on Docker Desktop for Mac with the VirtioFS file sharing implementation failed with `Could not resolve "./open-next.config.mjs"`. VirtioFS can create the compiled `open-next.config.mjs` and `open-next.config.edge.mjs` in `.open-next/.build` with the write-only `0200` mode, and the copy of that file into `.open-next/server-functions/default` inherited it, so esbuild could not read it.

The build now restores the owner read permission (`0644`) on any file in `.open-next/.build` that lacks it, right after the directory is populated. Files with a normal mode are left untouched.
