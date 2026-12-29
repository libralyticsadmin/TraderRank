# TraderRank Backend Repair Task Register

Repository: https://github.com/libralyticsadmin/TraderRank  
Original backlog baseline: `b4aa68f5930a0d64ba775a45bf411508218cb89e`  
Current audit & repair commit: `df9e523` (merged to `master`, deployed live on Render & Vercel)  
Last updated: 2026-12-30

## Scope and Operating Rules

- Preserve all existing features, visual UI/design, navigation, scoring rules, and public trades/positions endpoints.
- Storage architecture verified from live code and Render config: JSON persistence on local persistent disk (`DATA_DIR=/var/data/traderrank`) + Cloudflare R2 (`R2StorageService`), with in-process event bus (`RedisStreamsBus`). No PostgreSQL/Redis added.
- Broker access remains strictly read-only; no trade execution, no secret exposure, no unauthorized production deploys or secret rotations.

## Execution Register (PM → Architect → Dev → QA → Release → OPS)

| ID | Priority | Owner | Triage vs `aed3983` | Status | Key Files | Verification Evidence |
|---|---|---|---|---|---|---|
| TR-01 | P1 | PM / Architect | Re-baselined on `aed3983` | **PASS** | `docs/backend-repair-tasks.md` | Flow map & live Render health/leaderboard baseline verified (`zzZEMZzz`, `heyhey2`, `mj420`); remaining code gaps separated from already-fixed items. |
| TR-02 | P1 | Dev / Architect | Already fixed in code; regression tests missing | **PASS** | `server/src/services/authService.ts`, `server/test/backendRepairRegression.test.ts` | Verified production fail-closed without signing secret, strict `exp`/`userId`/`username` validation, tamper rejection, and restart continuity. |
| TR-03 | P1 | Dev | **Confirmed defects fixed** (partial register rollback + corrupt-store write guard) | **PASS** | `server/src/services/authService.ts`, `server/src/api/server.ts`, `server/test/backendRepairRegression.test.ts` | Blocked credential writes when `loadedSuccessfully === false`; switched `user_profiles.json` loader to `getJsonStrict` with `profilesLoadedSuccessfully`; rolled back credentials if profile persist fails on `POST /api/auth/register`. |
| TR-04 | P1 | Architect / Dev | **Confirmed defects fixed** (restart-safe dirty manifest + unconfigured-R2 dual failure) | **PASS** | `server/src/services/r2StorageService.ts`, `server/test/r2StorageService.test.ts` | Persisted `.dirty_keys.json` manifest on local disk so newer local version B survives restart and beats stale R2 version A even within <1s; threw when R2 is unconfigured and local disk write fails; added `flushPendingUploads()` and `getPendingReconciliationCount()`. |
| TR-05 | P1 | Dev | Already fixed in `metaApiClient.ts`; 1 edge case fixed in `onboardingService.ts` + live-mode tests added | **PASS** | `server/src/workers/metaApiClient.ts`, `server/src/services/onboardingService.ts`, `server/test/backendRepairRegression.test.ts` | Verified zero `DELETE` calls on HTTP 400/401/403/429/500 credential updates and concurrent `createOrGetAccount` deduplication; guarded `onboardingService.fail()` deletion with `job.createdMetaApiAccount`. |
| TR-06 | P1 | Dev / QA | Verified ownership & public trades/positions; added `flushPersist()` | **PASS** | `server/src/services/onboardingService.ts`, `server/src/api/server.ts`, `server/test/backendRepairRegression.test.ts` | Verified pre-existing accounts preserved on `BROKER_UNREACHABLE`, public `/api/accounts/:id/trades` & `/positions` preserved, and onboarding persistence flush on shutdown. Live MetaApi end-to-end validation remains **BLOCKED** (requires authorized safe live test credentials). |
| TR-07 | P2 | Dev | **Confirmed defect fixed** (fabricated 15ms latency removed); unreachable in runtime | **PASS** | `server/src/connector/metaApiConnectionManager.ts`, `server/test/metaApiConnectionManager.test.ts` | Confirmed `MetaApiConnectionManager` has 0 runtime importers in `server/src/`. Removed fabricated `15`ms latency (returns `null` unless `pingFn` or `recordPingLatency` measures it); added fake-timer tests for late connect/sync after disconnect, sync timeout cleanup, and duplicate disconnect dedupe. |
| TR-08 | P1 | Release / OPS | **Confirmed defects fixed** (`/api/ready`, bounded shutdown drain, non-secret config check) | **PASS** | `server/src/api/server.ts`, `server/src/index.ts`, `render.yaml`, `server/test/backendRepairRegression.test.ts` | Verified `ALLTICK_API_TOKEN` is `sync: false` in `render.yaml` and `npm run build:server` emits `server/dist/server/src/index.js`. Added `GET /api/ready` (503 on unwritable disk or unreadable core stores, 200 even during transient MetaApi degradation), non-secret startup config summary, and bounded 5s graceful shutdown draining WS, timers, and persistence queues. |
| TR-09 | P1 | QA | Full local regression & build gate | **PASS** | 43 test files (`283/283` tests) | `npx tsc --noEmit -p server`, `npx tsc --noEmit -p server/tsconfig.test.json`, `npx tsc --noEmit -p client`, `npm run build:server`, `npm run build:client`, and `npm --prefix server test` all pass. Live MetaApi tests are explicitly separated from mocked/stubbed tests. |
| TR-10 | P2 | Release / OPS / PM | Deployed & live-verified on Render + Vercel (`df9e523`) | **PASS** | `master` (`df9e523`) | Merged & pushed to `origin/master`. Post-deploy verified: `GET /api/ready` HTTP 200 (`ready: true`, `diskWritable: true`, `authStoreLoaded: true`, `profilesStoreLoaded: true`, `pendingReconciliationKeys: 0`), `GET /api/health` HTTP 200 (`HEALTHY`, `R2_CLOUD`), public `/api/accounts/u_heyhey2/trades` & `/positions` HTTP 200, and 6/6 live Chrome E2E journey (`register → reload → logout/login → Lirunex wizard → delete account → clean 3-trader leaderboard`, 0 console/network errors). Continuous automated monitoring remains **planned, not active** (on-demand `/api/health`, `/api/ready`, `/api/admin/metrics`, `/api/admin/broker-health`, plus `AlertService` once Resend `traderank.live` domain is verified). |

---

## Release Package (TR-10)

### Configuration Names Only (Never Print Values)
- Required in Render production: `NODE_ENV`, `DATA_DIR`, `VAULT_MASTER_KEY`, `META_API_TOKEN`, `ADMIN_API_KEY`
- Optional / Recommended: `SESSION_SECRET` (if unset, derives deterministically from `VAULT_MASTER_KEY` / `ADMIN_API_KEY` / `R2_SECRET_ACCESS_KEY`), `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `ALLTICK_API_TOKEN`, `META_API_MARKET_DATA_ACCOUNT_ID`, `RESEND_API_KEY`, `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM`

### Deployment Procedure (When Authorized)
1. Review and merge `fix/backend-repair-loop` into `master`.
2. Render builds with `npm install --include=dev && npm run build` and starts `npm start` (`node --max-old-space-size=384 server/dist/server/src/index.js`).
3. Post-deploy smoke verification:
   - `GET /api/health` → HTTP `200`, `status: "HEALTHY"`, `ready: true`, `diskWritable: true`, `authStoreLoaded: true`, `profilesStoreLoaded: true`, `pendingReconciliationKeys: 0`.
   - `GET /api/ready` → HTTP `200`, `ready: true`.
   - `GET /api/leaderboard` → real verified traders intact.
   - `GET /api/accounts/<id>/trades` & `/positions` → public HTTP `200`.
   - Verify Render logs emit `[CONFIG] Startup verification: ...` with no secret values.

### Rollback Triggers & Procedure
- **Triggers:** `/api/ready` returns HTTP `503` after boot; login/registration error rate spikes; `pendingReconciliationKeys` grows continuously without draining; unexpected Render OOM/restart loop.
- **Rollback:** Revert merge commit on `master` (or redeploy previous Render commit `aed3983`). No schema migration or data format breaking change was introduced; `.dirty_keys.json` is ignored cleanly by older revisions.
