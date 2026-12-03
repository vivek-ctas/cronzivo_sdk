# CronZivo SDK — P0 Spec Verification

**Goal:** parity matrix verification before SDK scaffold (P1+). STOP after SPEC approval.

## 0. Source Repos (truth order)
| Role | Path |
|---|---|
| SDK repo (agent works here) | `/home/ctas/vivek-ctas/Projects/cronzivo_sdk` |
| Reference server #1 (verified with panel) | `/home/ctas/vivek-ctas/barcode_scanner/scanFlow_api` |
| Reference server #2 (NestJS, fail-open) | `/home/ctas/vivek-ctas/Projects/Saas/saas_manage_cron/nest_cron_manage` |
| Contract (authority) | `/home/ctas/vivek-ctas/Projects/cronzivo_api/docs/` → `openapi/management-api.v1.yaml`, `management-token.md` |
| Consumer of contract | `/home/ctas/vivek-ctas/Projects/cronzivo_panel` → Zod schemas |

**Truth order when sources disagree:** contract docs > ScanFlow tests (proven with panel) > SellerBuz > this plan. Every disagreement written down in P0 with decision.

## 1. Contract (read-only)
- Read `openapi/management-api.v1.yaml` — list every route, shape, error code, pagination, CORS, rate limit, body size
- Read `management-token.md` — frozen HKDF/JWT vectors, expired-negative skew (±60s)
- Read `PRODUCT_INTEGRATION_GUIDE.md` — integration scope
- **Decision:** SDK must conform to this contract verbatim; any mismatch → decision recorded in matrix

## 2. ScanFlow (read-only)
- Read `src/cron/management/*` — 4 collections, field names, indexes, TTL
- Read `tests/cron-management.test.ts` — test counts, shapes, assertions
- Read `tests/auto-connect.test.ts` — auto-connect test patterns
- Read `docs/CRON_MANAGEMENT.md` — env vars, rollout checklist
- **Noted framework-specific:** Express/Mongoose/Joi/Redis heartbeat
- **Portable core:** cron parsing, token HKDF, registry, scheduler adapter, runner (lease/timeout/overlap), bulk FIFO, audit, pagination/cursors, health/capabilities, Web-standard handler, fail-open fallback, auto-connect (node:http/https)

## 3. SellerBuz (read-only)
- Read `src/cron/management/*` — gate/fail-open, `cron` package timers, native Mongo, custom validation
- Read `test/cronzivo-*` test suites — test counts, assertions
- Read `docs/CRON_MANAGEMENT.md` — rollout checklist, TZ normalization
- **Noted:** `subscription_expiry` deferred (saas_api authority conflict); legacy `/crons` guards; `CRONZIVO_ENABLED=false` default

## 4. Panel (read-only)
- Read Zod schemas for product responses — what panel requires vs what both servers return
- Confirm audience format: `<PRODUCT_CODE>\|<ENVIRONMENT>`

## 5. Baseline Numbers
| Repo | Test Suites | Tests | Real-DB |
|---|---|---|---|
| ScanFlow | ? | ? | ? (if dev DB) |
| SellerBuz (nest_cron_manage) | **10** | **52** | **Yes** on `sellerbuz_cron_test` fallback |

*Only if DB name ends with `test`; otherwise static count.*

## 6. Decisions (chosen SDK behaviour)
| Capability | ScanFlow | SellerBuz | Contract | SDK Decision | Reason |
|---|---|---|---|---|---|
| Managed job IDs | `subscription_expiry_notification` only | `subscription_expiry_notification` + `subscription_expiry` (recent) | frozen | **Both jobs managed** | Plan requires phase 1.1 scope expansion |
| TZ normalization | `Asia/Calcutta` → `Asia/Kolkata` | `Asia/Calcutta` → `Asia/Kolkata` | same | **Same** | Both agree |
| Bulk queue cap | registry-size bounded | registry-size bounded | same | **Same** | Contract-compliant |
| Gate init safety | OnModuleInit after Mongo | OnModuleInit after Mongo | same | **Same** | Fail-safe verified |
| MAIL_* env vars | not mentioned | corrected in .env.example | same | **Same** | Plan requirement |
| Auto-connect | Node http/https, 5s timeout, retries 2/10/30s | same | same | **Same** | Plan requirement |
| Secrecy in logs | redact JWT/keys | redact JWT/keys | same | **Same** | Non-negotiable |

**Contradictions with this plan:** none found after review. All decisions aligned with plan decisions where both repos agree; where they differ, SDK decision follows contract > ScanFlow > SellerBuz order.

## 7. List Contradictions with This Plan
- None. All verified decisions match the SDK execution plan.

---

**STOP:** Submit SPEC.md for approval. No further implementation until SPEC.md approved.
