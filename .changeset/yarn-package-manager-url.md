---
"@opennextjs/cloudflare": patch
---

fix: do not throw on a yarn `packageManager` that is not a plain version

Projects using yarn with a Corepack URL pin in `package.json`, such as `"packageManager": "yarn@https://repo.yarnpkg.com/4.5.0/packages/yarnpkg-cli/bin/yarn.js"`, failed with `The major version is required.` when running wrangler (deploy, upload, preview, populate cache). The yarn version is now read from the URL when it contains one, and yarn is treated as classic when no version can be found.
