---
"@opennextjs/cloudflare": patch
---

fix: read more than 100 tags from the KV and D1 tag caches

A KV bulk get accepts at most 100 keys and a D1 query at most 100 bound parameters. When a page had more than 100 tags, the lookup failed, the error was logged and swallowed, and the tags were treated as never revalidated, so the page kept being served after `revalidateTag` or `revalidatePath`. The tags are now read in batches of at most 100.
