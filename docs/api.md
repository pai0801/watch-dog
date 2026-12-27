# Watch-Dog Sentinel API Documentation

Base URL: `https://watch-dog.helperp.workers.dev`

> 客戶端專案的快速接入請從 [client-guide.md](client-guide.md) 開始；本檔是完整 API 參考。

## Authentication

Machine API requests authenticate with the project token as a Bearer token
(the legacy `X-Project-Token` header was removed 2026-09-04 — Bearer only):

```
Authorization: Bearer your-project-token-here
```

Each project has its own unique token, which you can generate in the Admin Dashboard.

The `/admin` dashboard is separate: it sits behind HTTP Basic Auth — an
account/password pair from the `ADMIN_ACCOUNT` / `ADMIN_PASSWORD` Worker
secrets (see README "Admin credentials"). The legacy `ADMIN_TOKEN` secret is
retired and no longer read.

---

## Endpoints

### POST /api/pulse

Report a heartbeat pulse from a service.

**Request:**
```http
POST /api/pulse
Authorization: Bearer your-project-token
Content-Type: application/json

{
  "check_name": "database-health",
  "status": "ok",
  "message": "Database responding in 12ms",
  "latency": 12
}
```

**Request Fields:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| check_name | string | Yes | Name of the check |
| status | string | No | "ok" or "error" (default: "ok") |
| message | string | No | Optional message |
| latency | number | No | Latency in milliseconds |

**Response:**
```json
{
  "success": true,
  "check_id": "my-service:database-health",
  "status": "ok",
  "timestamp": 1738464000
}
```

**Error Responses:**

| Status | Description |
|--------|-------------|
| 400 | Bad Request (invalid JSON, missing check_name) |
| 401 | Unauthorized (missing token) |
| 403 | Forbidden (invalid token) |
| 404 | Not Found (check not registered) |

---

### PUT /api/config

Update project and check configurations. **Registration is closed** (2026-09-05):
the project must already exist (created by the operator via `/admin`) — an
unknown `project_id` returns 404. An existing project additionally requires its
own token (403 on mismatch).

**Request:**
```http
PUT /api/config
Authorization: Bearer your-project-token
Content-Type: application/json

{
  "project_id": "my-service",
  "display_name": "My API Service",
  "checks": [
    {
      "name": "health",
      "display_name": "Health Check",
      "type": "heartbeat",
      "interval": 60,
      "grace": 10,
      "threshold": 3,
      "cooldown": 300
    }
  ]
}
```

**Request Fields:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| project_id | string | Yes | Unique project identifier (lowercase, numbers, hyphens) |
| display_name | string | Yes | Human-readable name |
| checks | array | Yes | Array of check configurations |

**Check Config Fields**（defaults and actual clamps — out-of-range values are silently clamped, invalid entries silently skipped; trust `checks_registered` in the response）:

| Field | Type | Default | Accepted | Description |
|-------|------|---------|----------|-------------|
| name | string | - | `[a-z0-9-]` style, validated | Check name (unique within project) |
| display_name | string | - | - | Display name |
| type | string | - | `heartbeat` \| `event` | Others are skipped |
| interval | number | 300 | clamped 10–604800 (max 7 days) | Pulse interval (seconds), heartbeat only |
| grace | number | 60 | clamped 0–3600 | Grace period (seconds) |
| threshold | number | 1 | clamped 1–1 (fixed at 1) | Failures before alert |
| cooldown | number | 900 | clamped 0–900 | Alert cooldown (seconds); 0 = use global silence |
| monitor | 0 \| 1 | 1 | 0 or 1 | 0 = accept pulses but never alert; omit to keep the stored value |

**Top-level payload fields:**

| Field | Type | Description |
|-------|------|-------------|
| checks_replace | boolean | Replace-set semantics: this project's checks NOT listed in `checks` — and their logs — are deleted. **漏列即刪.** Default `false` (pure upsert). Scoped to this project only. |

> Note: `threshold` is currently pinned to 1 by the server-side clamp — sending `3` behaves as `1`.

> Initial `last_seen`: a newly registered heartbeat check starts at the registration timestamp, so the first DEAD can only fire after `interval + grace` — never on the next cron tick before the client's first pulse. Updating an existing check does not reset `last_seen` (a config refresh cannot mask a stale service). Event checks start at `0` and only move when an event/pulse is reported.

**Response:**
```json
{
  "success": true,
  "project_id": "my-service",
  "message": "Configuration updated",
  "checks_registered": 1,
  "checks_deleted": 0
}
```

**Error Responses:** 400 (invalid body/charset) · 401 (no token) · 403 (wrong token) · **404 (unknown project — registration is closed, ask the operator)**

---

### GET /api/status

Get all projects and their check statuses.

**Response:**
```json
{
  "projects": [
    {
      "id": "my-service",
      "display_name": "My API Service",
      "maintenance_until": 0,
      "in_maintenance": false,
      "checks": [
        {
          "id": "my-service:health",
          "name": "health",
          "display_name": "Health Check",
          "type": "heartbeat",
          "status": "ok",
          "last_seen": 1738464000,
          "is_stale": false
        }
      ]
    }
  ],
  "timestamp": 1738464000
}
```

---

### GET /api/status/:projectId

Get status for a specific project.

**Response:**
```json
{
  "project": {
    "id": "my-service",
    "display_name": "My API Service",
    "in_maintenance": false
  },
  "checks": [...],
  "timestamp": 1738464000
}
```

---

### POST /api/maintenance/:projectId

Toggle maintenance mode for a project (suppresses alerts during maintenance).

**Requires the project token** (`Authorization: Bearer ...`) — unauthenticated
callers cannot mute alerts.

**Request:**
```http
POST /api/maintenance/my-service
Authorization: Bearer your-token
Content-Type: application/json

{
  "enabled": true,
  "duration": 3600
}
```

**Request Fields:**

| Field | Type | Description |
|-------|------|-------------|
| enabled | boolean | true to enable, false to disable |
| duration | number | Duration in seconds (when enabling) |

**Response:**
```json
{
  "success": true,
  "project_id": "my-service",
  "maintenance_mode": true,
  "maintenance_until": 1738467600
}
```

---

### GET /api/cf-usage

Read-only CF quota usage feed for cross-project automation (other repos' Claude Code). Requires the static usage token — **not** a project token.

**Request:**
```http
GET /api/cf-usage?account=helperp&detail=1
Authorization: Bearer <CF_USAGE_API_TOKEN>
```

**Query Parameters:**

| Param | Type | Description |
|-------|------|-------------|
| account | string | Optional. Filter to one account by label (unknown label → 404) |
| detail | string | Optional. `1` = include per-resource detail (live GraphQL query, 5-min per-isolate cache) |

**Response:**
```json
{
  "generated_at": 1738464000,
  "quota_reset": "UTC 00:00 (Taipei 08:00)",
  "accounts": [
    {
      "label": "helperp",
      "plan": "free",
      "last_polled_at": 1738463000,
      "metrics": [
        { "metric": "d1_rows_read", "label": "D1 rows 讀取", "value": 1000000, "quota": 5000000, "pct": 20, "projected_eod": null }
      ],
      "detail": {
        "label": "helperp",
        "fetchedAt": 1738464000,
        "groups": [
          { "type": "d1", "title": "D1 Databases", "items": [ { "name": "watch-dog-db", "metrics": { "d1_rows_read": 900000, "d1_rows_written": 5000 } } ] }
        ]
      }
    }
  ]
}
```

`quota`/`pct` are `null` for record-only metrics (no free-tier quota). With `detail=1`, each account also carries `detail.groups[]` (type ∈ workers/pages/d1/kv/r2, at most one group per resource type; types with zero resources are omitted) listing per-resource `items` (`name` + `metrics`); a per-account fetch failure yields `detail_error` on that account only. Status codes: 401 = missing or invalid usage token (this endpoint never returns 403), 404 = unknown `account` label, 200 = success — including `detail=1` per-account failures (`detail_error`; HTTP stays 200); a usage-data load failure returns 500 (see Error Responses). The response never contains account ids, resource ids, or token values. Usage token provisioning lives in SECRETS.md (`CF_USAGE_API_TOKEN`).

---

## Error Responses

All endpoints may return error responses:

| Status | Description |
|--------|-------------|
| 400 | Bad Request (invalid JSON, missing fields) |
| 401 | Unauthorized (missing token) |
| 403 | Forbidden (invalid token) |
| 404 | Not Found (check doesn't exist) |
| 500 | Internal Server Error |

**Error Response Format:**
```json
{
  "error": "Error message here"
}
```

---

## Check Types

### Heartbeat Checks

Services must send pulses at regular intervals:

```python
# Every 60 seconds
while True:
    watchdog.pulse("health", status="ok", latency=12)
    time.sleep(60)
```

If pulses stop arriving, the check is marked DEAD after `interval + grace` seconds.

### Event Checks

Event checks only alert when an error is reported:

```python
try:
    do_something()
except Exception as e:
    watchdog.pulse("payment_failure", status="error", message=str(e))
```

---

## Alert Behavior

1. **Threshold**: Number of consecutive failures before alerting (currently fixed at 1 by clamp)
2. **Cooldown**: Minimum time between alerts for same check (0 = use the global silence period; a value > 0 overrides it for this check)
3. **Maintenance**: Alerts suppressed when project is in maintenance mode
4. **Monitor off**: A check paused in the admin UI (monitor = 0) still accepts pulses but never alerts

Alert levels:
- **Critical**: Service is DEAD (no pulse received)
- **Warning**: Service reported ERROR status
- **Recovery**: Service recovered from DEAD/ERROR state

---

## Scheduler Hub API

The scheduler hub is a **dumb ticker**: projects register fixed-interval HTTPS
callbacks; every minute the cron advances due schedules and POSTs the callback
with an HMAC signature. There is no admin write path — projects self-serve
with their existing project token (Bearer). Full client-facing contract and a
copy-paste verify recipe: [client-guide.md](client-guide.md#接收排程觸發scheduler-hub).

### POST /api/schedules

Register a schedule. The per-schedule secret (64 hex chars) is returned
**EXACTLY ONCE**, in this response — it is never selectable again by any
endpoint (admin included).

```bash
curl -X POST https://watch-dog.helperp.workers.dev/api/schedules \
  -H "Authorization: Bearer <PROJECT_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"my-service","name":"hourly-job","callback_url":"https://my-service.example.com/hooks/tick","interval_minutes":60,"retry_count":1,"alert_after_failures":3}'
```

**Request fields:**

| Field | Type | Required | Clamp / Default | Notes |
|-------|------|----------|-----------------|-------|
| `project_id` | string | yes | — | 1-63 chars, lowercase letters/digits/hyphens, alphanumeric first; must exist and match the Bearer token |
| `name` | string | yes | — | 1-64 chars `[a-zA-Z0-9_-]`, alphanumeric first; unique per project (duplicate → 409) |
| `callback_url` | string | yes | — | `https://` only, ≤500 chars |
| `interval_minutes` | number | no | 1–10080, default 60 | |
| `retry_count` | number | no | 0–1, default 0 | 1 = one immediate retry after a failed fire |
| `alert_after_failures` | number | no | 0–100, default 0 | 0 = alerting off |

**Response** `201`-shaped `200` with the schedule incl. `secret`:

```json
{
  "success": true,
  "schedule": {
    "id": 7,
    "project_id": "my-service",
    "name": "hourly-job",
    "callback_url": "https://my-service.example.com/hooks/tick",
    "interval_minutes": 60,
    "retry_count": 1,
    "alert_after_failures": 3,
    "next_run_at": 1760000400,
    "last_run_at": null,
    "last_status": null,
    "consecutive_failures": 0,
    "paused": 0,
    "created_at": 1760000000,
    "secret": "<64 hex chars — shown only here>"
  }
}
```

Errors: `400` invalid JSON / missing required fields / invalid `project_id`,
`name`, or `callback_url` / numeric field not a real number (`interval_minutes
must be a number` etc. — `"60"` or `true` are rejected, fail-loud); `401`/`403`
wrong or missing Bearer token; `404` unknown `project_id`; `409` duplicate
`name` within the project.

### GET /api/schedules?project_id=

List the caller's own schedules, ordered by name. **No secrets** in the
response. `401`/`403` on auth failure, `400` if `project_id` is missing.

```json
{ "schedules": [ { "id": 7, "project_id": "my-service", "name": "hourly-job", "...": "..." } ] }
```

### GET / PUT / DELETE /api/schedules/:id?project_id=

Single-schedule access. `project_id` query param is always required; the
project is authenticated and must own the row — a foreign project's schedule
returns **404** (no existence oracle across projects). `400` invalid id or
missing `project_id`.

- `GET` → `{ "schedule": { ...public fields, no secret } }`
- `PUT` → partial update; returns `{ "success": true, "schedule": {...} }`
- `DELETE` → `{ "success": true, "deleted": 7 }`

**PUT fields** (all optional, same clamps as registration): `name`,
`callback_url`, `interval_minutes`, `retry_count`, `alert_after_failures`
(numerics fail-loud on non-numbers as above), `paused` — must be `0` or `1`,
any other value is a `400` (fail-loud, never silently ignored).

**Semantic notes (frozen behavior):**

1. **The secret is returned exactly once, at creation.** No endpoint — list,
   get, PUT response, or admin overview — ever returns it again. Lose it and
   the only recovery is delete + re-register (new secret).
2. **PUT changing `interval_minutes` does NOT recompute `next_run_at`.** The
   new cadence applies from the next advance; the currently pending fire keeps
   the old timing.
3. **`next_run_at` advances BEFORE firing** — at-most-once per period. A
   failing target is never re-hammered within its interval (it waits one full
   interval before the next attempt; `retry_count: 1` adds a single immediate
   retry reusing the same signature timestamp, so client freshness windows
   should tolerate ≥ ~60s). Consecutive failures crossing
   `alert_after_failures` (N > 0) send a Slack warning to the operator;
   success resets the counter. **There is no auto-pause** — `paused` is
   project-self-set only.

### Fire contract (hub → your callback)

Every due schedule receives:

- **Method/headers**: `POST`, `Content-Type: application/json`, plus
  `X-Schedule-Signature: t=<fired_at>,v1=<hex>` where
  `v1 = HMAC-SHA256(secret, "<fired_at>.<schedule_id>.<scheduled_at>")`
- **Body** (unix seconds): `{"schedule_id": 7, "scheduled_at": 1760000000, "fired_at": 1760000001}`
- **Ack**: any `2xx` response. Anything else, or a **10s timeout**, records
  one failure.

Verify the signature before trusting the body — see the copy-paste recipe in
[client-guide.md](client-guide.md#接收排程觸發scheduler-hub).

### GET /admin/schedules

Read-only overview for the operator (Basic Auth). Secret is never selected.
No admin write path exists by design — projects manage their own schedules.

---

## External Engine Trigger

### POST /api/engine/trigger

第二觸發源（rn1g VPS cron，2026-10-24）：CF cron dispatch 抖動/中斷時保證偵測引擎持續運轉。與 CF cron 共用同一 `runEngineTick`，行為完全一致。

- **Auth**：`Authorization: Bearer <TRIGGER_TOKEN>`（專用靜態 secret；未設定 → `503` fail-closed）
- **去重**：30 秒 recency guard——前一 tick（CF cron 或另一次 trigger）剛跑過 → `{ ok: true, skipped: true, lastTickAgoSec: N }`，不重跑
- **成功**：`{ ok: true, skipped: false }`
- 錯誤回應：`401`（token 錯）、`503`（wiring 缺）

---

## Issues Collector API（WATCHDOG-015/016，2026-10-31）

> 狀態機與處置車道契約：`docs/WINDMILL-CONTRACT.md`（SSoT）；觀察頁 `GET /issues`（公開唯讀）。

### POST /api/ingest/issues

CF Workers Issues Automations 的 generic webhook 目的地。

- **Auth**：`cf-webhook-auth: <ISSUES_INGEST_TOKEN>` header（CF Notifications 標準機制；`Authorization: Bearer` 同值也收，方便 curl 手測）
- **Body**：CF webhook JSON payload（tolerant 解析；非 object → `400`）
- **行為**：新 fingerprint → `open` ＋ warning 警報（maintenance 靜音）；resolved 事件 → 關閉＋recovery；done/resolved 後再觸發 → regression 新 episode
- **成功**：`{ ok, issue_id, changed, state }`；未設定 secret → `503` fail-closed

### POST /api/issues/report

服務**自評分級**主動掛號（WATCHDOG-016）——認證同 `/api/pulse`（project token，token 反查 project）。

- **Auth**：`Authorization: Bearer <project-token>`
- **Body**：`{ title (必填), severity?: 'warning'|'critical', fingerprint?, message?, check_name? }`
- **行為**：fingerprint 去重（同指紋重複 → `last_seen` 推進不重複掛號）；分級判準見 `docs/client-guide.md`
- **成功**：`{ ok, issue_id, changed, state }`

### Windmill 處置車道（`/api/windmill/*`）

認領-回報循環，全部 `Authorization: Bearer <WINDMILL_TOKEN>`（未設定 → `503`）：

| Endpoint | 行為 | 錯誤 |
|---|---|---|
| `GET /api/windmill/issues` | listClaimable：`open` ＋ claimed 洩漏回收（claim 超 30 分無 heartbeat） | — |
| `POST /api/windmill/heartbeat` | Windmill 存活心跳（自舉 `automation:windmill-pulse` check——Windmill 死也會被偵測） | — |
| `POST /api/windmill/issues/:id/claim` | `attempt_count+1`；超過 2 次自動嘗試 → `escalated`＋critical＋email；並自動設映射專案 maintenance 45 分 | `409` live claim/max-attempts |
| `POST /api/windmill/issues/:id/feedback` | `status: done\|failed\|skipped` → 對應狀態轉移（failed → open 重試或 escalated） | `409` 非 claimed 狀態 |

### GET /issues

公開唯讀觀察頁（HTML，htmx 輪詢）——只顯示 title/狀態/認領標記等詮釋資料；raw payload 留在 DB 不進頁面。
