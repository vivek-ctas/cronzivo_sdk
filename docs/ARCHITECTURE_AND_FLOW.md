# CronZivo SDK — Current Architecture, File Structure & Flow

> **Purpose:** Complete technical reference for `/home/ctas/vivek-ctas/Projects/cronzivo_sdk` covering the current file layout, runtime flows, modules, functions, Management API v1 routes, MongoDB collections, and consumer integrations (`scanFlow_api`, `nest_cron_manage`). Written so any developer or AI agent can understand the entire SDK without guessing.

---

## 1. Overview & Architecture (Pull Model)

CronZivo uses a **pull-based control plane** — CronZivo API (`:6000`) and Panel (`:6001`) never push cron jobs into products, and products never push execution callbacks back to CronZivo (except optional boot-time `auto-connect`).

```text
CronZivo API (:6000)
  ├── Stores product/environment registry
  └── Mints short-lived management JWT (HKDF-SHA256 + HS256)
        │
        ▼
CronZivo Panel (:6001)
  └── Calls product Management API directly from browser (under CRONZIVO_MGMT_PREFIX)
        │
        ▼
Product Service (Express / NestJS / Next.js) + @cronzivo/* SDK
  ├── Owns job definitions & handlers in code
  ├── Runs scheduled & manual executions (cron-parser + 30m lease)
  ├── Persists schedules, executions, logs, and audits in product MongoDB (tbl_cron_*)
  └── Exposes Cron Management API v1 (/internal/cron/*)
```

---

## 2. Current File Structure (`cronzivo_sdk`)

```text
cronzivo_sdk/
├── package.json                        # npm workspaces; "build" (tsup ESM+CJS+d.ts), "test" (vitest run)
├── docs/
│   ├── SPEC.md                         # P0 parity matrix & contract decisions
│   └── ARCHITECTURE_AND_FLOW.md        # This document
├── examples/
│   └── express-basic/
│       ├── package.json
│       └── server.ts                   # 3 fake side-effect-free jobs using createCronzivo()
└── packages/
    ├── contract/                       # @cronzivo/contract — zero runtime deps
    │   ├── index.ts                    # Frozen constants, error codes, TS interfaces, TOKEN_VECTORS
    │   └── contract.test.ts            # 19 tests
    ├── core/                           # @cronzivo/core — framework-free runtime
    │   ├── index.ts                    # Public barrel exports
    │   ├── config.ts                   # CRONZIVO_* env loader & validation
    │   ├── token.ts                    # HKDF-SHA256 key derivation + HS256 JWT verify/mint
    │   ├── cron.ts                     # 5-field cron validation, next-5-runs, TZ normalization
    │   ├── errors.ts                   # ManagementError & contract error constructors
    │   ├── util.ts                     # Secret redaction (sanitizeText) & helpers
    │   ├── scheduler.ts                # Wall-clock timer manager
    │   ├── memory-store.ts             # In-memory CronStore implementation for tests
    │   ├── manager.ts                  # CronManager (1,705 lines: lifecycle, runner, lease, bulk queue, commands, views)
    │   ├── handler.ts                  # Web-standard Management API v1 HTTP router/handler
    │   ├── auto-connect.ts             # Optional POST /products/auto-connect client (node:http/https)
    │   └── core.test.ts                # 21 tests
    ├── store-mongo/                    # @cronzivo/store-mongo — native MongoDB driver
    │   ├── index.ts                    # MongoCronStore implementing CronStore (4 tbl_cron_* collections)
    │   └── conformance.test.ts         # 11 tests
    ├── express/                        # @cronzivo/express — Express 4/5 adapter
    │   └── index.ts                    # createCronzivo() + createExpressRouter()
    ├── nest/                           # @cronzivo/nest — NestJS 10/11 adapter
    │   └── index.ts                    # CronzivoModule, CronzivoGate, @CronzivoJob()
    └── next/                           # @cronzivo/next — Next.js / serverless adapter
        └── index.ts                    # createNextCronzivo() + handler() + tick()
```

---

## 3. End-to-End Runtime Flows

### 3.1 Boot & Fail-Open Safety Flow
1. Product loads `loadConfig()` from `CRONZIVO_*` environment variables.
2. **If `CRONZIVO_ENABLED=false`:** Management router is not mounted (or returns `503`), no DB writes occur, and product legacy/default timers continue running untouched.
3. **If `CRONZIVO_ENABLED=true`:**
   - Management router is mounted at `mgmtPrefix` (default `/internal/cron`) **before** global app auth/body parsers.
   - `manager.start()` initializes `store.init()` (creates collections/TTL indexes), runs `seedSchedules()` (inserts missing schedules only — **never overwrites custom schedules**), starts timers via `scheduler.ts`, and starts the reconcile loop (`CRONZIVO_RECONCILE_SEC`, default `15s`).
   - **Fail-open guarantee:** If `store.init()` fails or times out, `CronManager` falls back to in-memory code defaults so product crons **never stop running**, while `GET /health` reports `status: "degraded"`.
   - If `CRONZIVO_AUTO_CONNECT=true`, `autoConnectProduct()` sends `POST <CRONZIVO_API_URL>/products/auto-connect` in the background (5s timeout, retries `2s / 10s / 30s`, stops on `409`, never blocks boot).

### 3.2 Incoming HTTP Request Flow (`handler.ts`)
Every request to `/internal/cron/*` passes through:
1. **Request ID:** Reads/validates `X-Request-Id` or generates a UUID; echoed in response header & envelope.
2. **CORS:** Checks `Origin` against `config.allowedOrigins` (handles `OPTIONS` preflight).
3. **Rate Limit:** Per-IP sliding window (`120` requests / 60s → `429 RATE_LIMITED`).
4. **Auth (`token.ts`):** Verifies `Authorization: Bearer <jwt>`:
   - Pins algorithm to `HS256` (rejects others).
   - Derives 32-byte key via `crypto.hkdfSync('sha256', globalKey, 'cronzivo-mgmt-token-v1', '<PRODUCT_CODE>|<ENVIRONMENT>', 32)`.
   - Tries `apiKey`, then `apiKeySecondary` if configured.
   - Validates `iss === 'cronzivo'`, `aud`, `sub`, `iat`/`exp` (±60s skew, max TTL 900s), and `jti`.
   - Any failure returns generic `401 UNAUTHORIZED`.
5. **Body Limit:** Enforces max `10 KB` (`DEFAULT_BODY_LIMIT_BYTES`) → `413 PAYLOAD_TOO_LARGE`.
6. **Dispatch & Envelopes:** Returns `{ success: true, data, request_id }` or `{ success: false, error: { code, message, details? }, request_id }`.

### 3.3 Job Execution, Lease & Logging Flow (`manager.ts`)
- **Scheduled trigger:** Timer fires → checks `store.acquireLease(jobId, executionId, 30m)`. If another run holds the lease → records a `SKIPPED` execution row.
- **Manual trigger (`POST /jobs/:id/run`):** If lease is already held → returns `409 JOB_ALREADY_RUNNING`. Otherwise creates `RUNNING` execution row, returns `202 Accepted` immediately, and executes handler asynchronously.
- **Handler context (`ctx`):** `{ jobId, executionId, trigger, log(level, msg, data?), signal }`:
  - `ctx.log` writes bounded logs (`500` lines max per execution, `2000` chars per line) and redacts secrets/JWTs/Bearer tokens via `sanitizeText()`.
  - Handler timeout defaults to `30m` (`DEFAULT_TIMEOUT_MS`); returns optional summary string.
  - On finish (`SUCCESS` / `FAILED`), execution row is updated and lease is released.

### 3.4 Bulk Operations & FIFO Queue (`POST /bulk/run`)
- Accepts all runnable jobs not already running/queued; requires `confirm: true`.
- `CRONZIVO_BULK_RUN_CONCURRENCY` (default `1`) limits concurrent executions; extra accepted jobs wait in an in-memory FIFO queue (`status: "QUEUED"`), acquiring their execution row and lease only when dequeued.
- Every item in a bulk request shares a `bulk_id` in `tbl_cron_management_audits`.

---

## 4. Package & Function Reference

### `@cronzivo/contract` (`packages/contract/index.ts`)
- **Constants:** `CRONZIVO_API_VERSION` (`'v1'`), `CRONZIVO_INTEGRATION_VERSION` (`'1.0.0'`), `TOKEN_ALG` (`'HS256'`), `TOKEN_SALT` (`'cronzivo-mgmt-token-v1'`), `CRONZIVO_ERROR_CODES`, `TOKEN_VECTORS` (frozen from `management-token.md`), `DEFAULT_MGMT_PREFIX` (`'/internal/cron'`), `DEFAULT_RATE_LIMIT_PER_MINUTE` (`120`), `DEFAULT_BODY_LIMIT_BYTES` (`10240`).
- **Types:** `CronzivoConfig`, `CronJobDefinition`, `CronJobContext`, `CronStore`, `ScheduleDoc`, `ExecutionDoc`, `LogDoc`, `AuditDoc`, `JobView`, `BulkResult`, `Page<T>`, `ManagementRequest`, `ManagementResponse`.

### `@cronzivo/core` (`packages/core/`)
- `config.ts`: `loadConfig(input?)` — reads `CRONZIVO_*` env vars, applies defaults, validates config.
- `token.ts`: `deriveMgmtKey(globalKey, aud)`, `verifyMgmtToken(token, keys, expectedAud, now?)`, `mintMgmtToken(...)`.
- `cron.ts`: `validateCronExpression(expr)` (5-field only), `validateTimezone(tz)`, `normalizeTimezone(tz)` (`Asia/Calcutta` → `Asia/Kolkata`), `computeNextRuns(expr, tz, count)`.
- `errors.ts`: `ManagementError` and contract error helpers (`validationError`, `unauthorizedError`, `notFoundError`, `conflictError`, etc.).
- `util.ts`: `sanitizeText(input)` — redacts JWTs, Bearer tokens, and keys from logs/errors.
- `scheduler.ts`: `CronScheduler` — manages active `setTimeout` timers and wall-clock re-arming.
- `memory-store.ts`: `MemoryCronStore` — in-memory `CronStore` for unit tests and fail-open fallback.
- `manager.ts`: `CronManager` — `addJob()`, `start()`, `stop()`, `seedSchedules()`, `reconcile()`, `tick()`, `startJob()`, `stopJob()`, `runManual()`, `scheduleDryRun()`, `updateSchedule()`, `resetSchedule()`, `bulkStart()`, `bulkStop()`, `bulkRun()`, `listJobs()`, `getJob()`, `getStatus()`, `executions()`, `logs()`, `audit()`, `globalAudit()`, `capabilities()`, `health()`.
- `handler.ts`: `createManagementHandler({ manager, config, logger })` — framework-agnostic `(ManagementRequest) => Promise<ManagementResponse>`.
- `auto-connect.ts`: `autoConnectProduct(config)` — Node `http/https` POST to `/products/auto-connect`.

### `@cronzivo/store-mongo` (`packages/store-mongo/index.ts`)
- `MongoCronStore({ uri, dbName })` implementing `CronStore`:
  - `init()`, `close()`, `ping()`
  - `seedSchedules()`, `getSchedule()`, `listSchedules()`, `setScheduleEnabled()`, `updateSchedule()` (optimistic `expected_version`)
  - `acquireLease()`, `releaseLease()`, `isLeaseHeld()`
  - `createExecution()`, `finishExecution()`, `getLastExecutions()`, `listExecutions()` (cursor-paginated)
  - `writeLog()`, `listLogs()`
  - `writeAudit()`, `listAudit()`
- **MongoDB Collections & TTLs:**
  - `tbl_cron_schedules` (unique `job_id`)
  - `tbl_cron_executions` (unique `execution_id`, `(job_id, started_at)`, TTL 30d)
  - `tbl_cron_job_logs` (`(execution_id, seq)`, TTL 30d)
  - `tbl_cron_management_audits` (`(job_id, ts)`, `bulk_id`, TTL 90d)

### `@cronzivo/express` (`packages/express/index.ts`)
- `createCronzivo(options?)` → returns `{ config, manager, store, job(def), router(), start(opts?), stop(), tick(now?) }`.
- `createExpressRouter({ manager, config, logger })` → Express 4/5 `Router` enforcing 10 KB `express.json` limit and forwarding requests to `createManagementHandler`.

### `@cronzivo/nest` (`packages/nest/index.ts`)
- `CronzivoModule.forRoot(options)` / `CronzivoModule.forRootAsync(options)`
- `@CronzivoJob(options)` method decorator + `registerCronzivoJobsFromProvider(provider, gate)`
- `CronzivoGate` (`OnModuleInit`, `OnApplicationShutdown`) — provides `isEnabled()`, `isReady()`, `isManaged(jobId)`, `mount(expressApp)` (mounts router before Nest global body parsers).

### `@cronzivo/next` (`packages/next/index.ts`)
- `createNextCronzivo(options?)` → returns `{ config, manager, store, job(def), handler(), tick(now?), start(), stop() }` using Web-standard `Request`/`Response` for Next.js Route Handlers and serverless `tick()` execution.

---

## 5. Management API v1 Endpoints (`core/handler.ts`)

| Method | Path (under `CRONZIVO_MGMT_PREFIX`) | Purpose |
|---|---|---|
| `GET` | `/health` | Health snapshot (`ok` / `degraded`, scheduler state, jobs count) |
| `GET` | `/capabilities` | Feature flags (`cancel_running: false`, `cron_seconds: false`, `executions_overview: false`, `stats: false`) |
| `GET` | `/jobs` | List all registered jobs (read-only) |
| `GET` | `/jobs/:id` | Single job view |
| `GET` | `/jobs/:id/status` | Job scheduling & runtime status |
| `POST` | `/jobs/:id/start` | Enable scheduled execution (idempotent) |
| `POST` | `/jobs/:id/stop` | Disable scheduled execution (idempotent) |
| `POST` | `/jobs/:id/run` | Trigger manual run (`202 Accepted` or `409 JOB_ALREADY_RUNNING`) |
| `POST` | `/jobs/:id/cancel` | Returns `501 CAPABILITY_NOT_SUPPORTED` |
| `PATCH` | `/jobs/:id/schedule` | Dry-run (`dry_run: true`, next 5 runs) or apply schedule (`expected_version`) |
| `POST` | `/jobs/:id/schedule/reset` | Reset schedule to code default |
| `GET` | `/jobs/:id/executions` | Paginated execution history |
| `GET` | `/jobs/:id/logs` | Execution log lines (`execution_id` filter) |
| `GET` | `/jobs/:id/audit` | Job-level management audit trail |
| `GET` | `/audit` | Environment-level management audit trail |
| `POST` | `/bulk/start` | Bulk enable (`confirm: true`, `job_ids`) |
| `POST` | `/bulk/stop` | Bulk disable (`confirm: true`, `job_ids`) |
| `POST` | `/bulk/run` | Bulk run with FIFO queue (`confirm: true`, `job_ids`) |

---

## 6. Consumer Integrations

- **`scanFlow_api` (Express + Mongoose):**
  - Uses `@cronzivo/express`, `@cronzivo/core`, `@cronzivo/store-mongo`, `@cronzivo/contract` from `./vendor/cronzivo-packs/`.
  - Thin wrapper files in `src/cron/management/` (`routes.ts`, `manager.ts`, `registry.ts`, `auto-connect.ts`, `token.ts`) register 4 jobs (`subscription_expiry`, `subscription_reminders`, `usage_purge`, `support_auto_close`).
  - Test suite (`tests/cron-management.test.ts` + `tests/auto-connect.test.ts`) covers job registration, health, CORS, conformance, and management API endpoints; all tests pass.

- **`nest_cron_manage` (SellerBuz — NestJS):**
  - Uses `@cronzivo/nest`, `@cronzivo/store-mongo`, `@cronzivo/contract`, `@cronzivo/core`, `@cronzivo/express` from `./vendor/cronzivo-packs/`.
  - `src/cron/cronzivo.module.ts` (`SellerbuzCronzivoModule`) registers `subscription_expiry_notification` and `subscription_expiry`; `src/main.ts` mounts `CronzivoGate` before Nest body parsers.
  - Legacy `CronManagerService` & `CronController` skip managed jobs and return `409 MANAGED_BY_CRONZIVO` on legacy mutations.

---

## 7. Build, Test & Packaging Commands

```bash
# In /home/ctas/vivek-ctas/Projects/cronzivo_sdk
npm run build     # tsup dual ESM + CJS + .d.ts build for all 6 packages
npm test          # vitest run (51 tests: 19 contract, 21 core, 11 store-mongo)
```

To pack tarballs for local/Docker consumers:
```bash
npm pack --workspace=@cronzivo/contract --workspace=@cronzivo/core --workspace=@cronzivo/store-mongo --workspace=@cronzivo/express --workspace=@cronzivo/nest --workspace=@cronzivo/next
```

---

## 8. Notes for Future Maintainability Refactor
- Currently `packages/core/manager.ts` is **1,690 lines** (combining runner, lease locking, bulk FIFO queue, schedule commands, and views), and package files sit flat at package roots without `src/` subfolders.
- When refactoring for readability, split `manager.ts` into `src/runner.ts`, `src/bulk-queue.ts`, `src/commands.ts`, `src/views.ts`, and a thin `src/manager.ts`, while keeping all public exports in `src/index.ts` unchanged so consumers require zero code changes.

