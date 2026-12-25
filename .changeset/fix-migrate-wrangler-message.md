---
"@opennextjs/cloudflare": patch
---

fix: correct the error message shown when `migrate` finds an existing Wrangler config file

The message joined two sentences without a separator and started the second one with a lowercase "if". The two cases are now printed on separate lines with proper punctuation.
