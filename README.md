# CronZivo SDK

TypeScript SDK for CronZivo product cron management. Products own cron execution; CronZivo owns visibility/control.

## Packages
- `@cronzivo/contract` - shared types/constants
- `@cronzivo/core` - manager, config, token verify, HTTP handler
- `@cronzivo/store-mongo` - MongoDB store
- `@cronzivo/express` - Express adapter
- `@cronzivo/nest` - NestJS adapter
- `@cronzivo/next` - Next.js adapter

## Quick install (tarballs)
```bash
npm run pack:all -- /path/to/product/vendor/cronzivo-packs
# then in product:
npm install ./vendor/cronzivo-packs/cronzivo-contract-*.tgz ... 
```

## Dev
```bash
npm install
npm run verify
```

See `QUICKSTART.md`, `MIGRATION.md`, `RELEASE.md`, and `docs/SPEC.md`.
