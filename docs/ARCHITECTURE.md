# CronZivo SDK Architecture & Package Structure

The `cronzivo_sdk` repository is a TypeScript monorepo containing 6 npm packages under the `@cronzivo/*` scope.

---

## 1. Packages Overview

| Package | Purpose |
| :--- | :--- |
| `@cronzivo/contract` | Shared TypeScript types, constants, error codes, cursor helpers, and test vectors. |
| `@cronzivo/core` | Cron runtime (`CronManager`), scheduler, distributed lease runner, HTTP route handlers, JWT management-token auth (HS256/HKDF-derived key), config loader, and `MemoryCronStore`. |
| `@cronzivo/store-mongo` | MongoDB implementation of `CronStore` (`MongoCronStore`) with index/TTL management and `{ db }` connection reuse. |
| `@cronzivo/express` | Express router adapter (`createExpressRouter`) that mounts the management routes on an Express app/router. |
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
│       ├── security/       # token.ts (JWT management token sign/verify)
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
2. **Job Execution & Logging (`runner.ts`, `log-buffer.ts`, `console-capture.ts`):**
   - When a timer fires (or a manual `run` command arrives), `runner.ts` acquires a distributed lease (`acquireLease`), creates an `ExecutionDoc`, enforces `timeoutMs` (mapped to `FAILED` with a clear `"Job timed out after ..."` message), and releases the lease.
   - **Logging (`ctx.log`):** Supports both callable `ctx.log(level, msg, data?)` and `ctx.log.info/warn/error/json`.
   - **`logDetail` policy (`auto` | `all` | `failures` | `minimal`):** `auto` picks `failures` for schedules firing every `<= 5 min` (buffers detail lines in memory and persists them only on `FAILED` or `WARN`/`ERROR`; clean runs keep `job started` + `job completed`) and `all` otherwise. Live tailing works only for `all`.
   - **`LogBuffer` & `writeLogs`:** Batches up to 25 lines or 1 s (`insertMany` in `@cronzivo/store-mongo`), caps at 500 lines × 2,000 chars per execution (appending `"output truncated at 500 lines"`), and writes `log_lines`, `warn_count`, `error_count` onto the execution doc.
   - **`captureConsole` (default `false`):** Opt-in per job via `AsyncLocalStorage` (captures `console.log/info/warn/error/debug` for that run; direct `process.stdout` writers like Winston transports are not captured — use `ctx.log`).
3. **Bulk Queue (`bulk-queue.ts`):** `POST /bulk/run` starts up to `CRONZIVO_BULK_RUN_CONCURRENCY` jobs immediately (`RUNNING`) and queues any remaining jobs (`QUEUED`). As each job finishes (`onBulkComplete`), `drainBulkQueue` automatically starts the next queued job until the queue is empty.
4. **Management HTTP Requests:** Requests from `cronzivo_panel` arrive directly at the adapter (`@cronzivo/express`, `@cronzivo/nest`, or `@cronzivo/next`) with `Authorization: Bearer <jwt>` (`aud = <PRODUCT_CODE>|<ENVIRONMENT>`), pass through `handler.ts` for rate limiting, HS256 JWT verification (via HKDF-SHA256 derived key), and route dispatch (`routes.ts`).

