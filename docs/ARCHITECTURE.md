# CronZivo SDK Architecture & Package Structure

The `cronzivo_sdk` repository is a TypeScript monorepo containing 6 npm packages under the `@cronzivo/*` scope.

---

## 1. Packages Overview

| Package | Purpose |
| :--- | :--- |
| `@cronzivo/contract` | Shared TypeScript types, constants, error codes, cursor helpers, and test vectors. |
| `@cronzivo/core` | Cron runtime (`CronManager`), scheduler, distributed lease runner, HTTP route handlers, HMAC auth, config loader, and `MemoryCronStore`. |
| `@cronzivo/store-mongo` | MongoDB implementation of `CronStore` (`MongoCronStore`) with index/TTL management and `{ db }` connection reuse. |
| `@cronzivo/express` | Express router adapter (`createExpressRouter`) with raw-body capture for HMAC verification. |
| `@cronzivo/nest` | NestJS integration (`CronzivoModule`, `CronzivoGate`, `@CronzivoJob` decorator). |
| `@cronzivo/next` | Next.js App Router adapter (`createNextHandler`) for serverless/Next route handlers. |

---

## 2. Internal Module Layout

```text
packages/
├── contract/
│   ├── index.ts
│   └── src/
│       ├── constants.ts
│       ├── errors.ts
│       ├── types.ts
│       └── vectors.ts
├── core/
│   ├── index.ts
│   └── src/
│       ├── commands/       # lifecycle.ts, schedule.ts, bulk.ts
│       ├── config/         # config.ts
│       ├── cron/           # cron.ts (expression & timezone validation)
│       ├── http/           # handler.ts, routes.ts
│       ├── integration/    # auto-connect.ts
│       ├── runtime/        # manager.ts, runner.ts, scheduler.ts, bulk-queue.ts
│       ├── security/       # token.ts (HMAC-SHA256 sign/verify)
│       ├── stores/         # memory-store.ts
│       └── views/          # view-mappers.ts
├── store-mongo/
│   ├── index.ts
│   └── src/
│       ├── indexes.ts      # MongoDB indexes & TTL setup
│       ├── mappers.ts      # Document mappers & cursor helpers
│       └── mongo-store.ts  # MongoCronStore implementation
├── express/
│   └── index.ts            # Express adapter
├── nest/
│   ├── index.ts
│   └── src/
│       ├── decorator.ts    # @CronzivoJob & metadata registration
│       ├── gate.ts         # CronzivoGate lifecycle & fallback
│       ├── module.ts       # CronzivoModule.forRoot / forRootAsync
│       └── types.ts
└── next/
    └── index.ts            # Next.js App Router adapter
```

---

## 3. Runtime & Request Flow

1. **Startup:** `CronManager.start()` initializes the `CronStore`, seeds job definitions into `tbl_cron_schedules`, starts the in-memory `CronScheduler`, and runs periodic reconciliation so multi-instance deployments stay in sync.
2. **Job Execution:** When a timer fires (or a manual `run` command arrives), `runner.ts` acquires a distributed lease (`acquireLease`) in the store, creates an `ExecutionDoc`, captures structured logs, enforces `timeoutMs`, records duration/status (`SUCCESS`, `FAILED`, `TIMED_OUT`), and releases the lease.
3. **Management HTTP Requests:** Requests from `cronzivo_api` arrive at the adapter (`@cronzivo/express`, `@cronzivo/nest`, or `@cronzivo/next`), pass through `handler.ts` for rate limiting, raw-body SHA-256 + HMAC-SHA256 verification (`X-Cronzivo-Auth`), and route dispatch (`routes.ts`).

