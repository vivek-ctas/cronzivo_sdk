# Migration

1. Install SDK tarballs from `vendor/cronzivo-packs/`.
2. Replace custom management/token/HTTP/cron-store code with SDK adapter wiring.
3. Keep business job handlers/registry; register them via SDK `job()`.
4. Set `CRONZIVO_*` env vars; enable explicitly (`CRONZIVO_ENABLED=true`) where required.
5. Run SDK conformance against the product management endpoint before deploying.
6. Rollback: disable `CRONZIVO_ENABLED`/remove mount and redeploy previous product image; do not drop cron collections.
