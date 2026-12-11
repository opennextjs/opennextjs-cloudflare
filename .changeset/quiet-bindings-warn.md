---
"@opennextjs/cloudflare": patch
---

fix: warn at build time when a cache override's binding is missing from the wrangler config

A cache or queue override whose binding is not declared in the wrangler configuration only failed at runtime. For example the memory queue dropped ISR revalidations without a `WORKER_SELF_REFERENCE` service binding, and the incremental and tag caches silently did nothing.

`opennextjs-cloudflare build` now warns, with the entry to add, when the configured override needs a binding that the wrangler configuration of the selected environment does not declare:

- memory queue: `WORKER_SELF_REFERENCE` (`services`)
- Durable Object queue: `NEXT_CACHE_DO_QUEUE` (`durable_objects`)
- R2 incremental cache: `NEXT_INC_CACHE_R2_BUCKET` (`r2_buckets`)
- KV incremental cache: `NEXT_INC_CACHE_KV` (`kv_namespaces`)
- D1 tag cache: `NEXT_TAG_CACHE_D1` (`d1_databases`)
- KV tag cache: `NEXT_TAG_CACHE_KV` (`kv_namespaces`)
- sharded Durable Object tag cache: `NEXT_TAG_CACHE_DO_SHARDED` (`durable_objects`)

Overrides that are not shipped by the adapter are not checked.
