# Secret 依賴清單 — watch-dog

> 人類合約：這份表告訴你「動了會死在哪裡」。機讀後設資料在 `.portability.toml [secrets.meta]`；敘述性欄位只在這裡，不雙寫。
> 補齊準則見 `~/Code/rules/references/SECRETS-CONTRACT-TEMPLATE.md` 與 10-SECRETS-CONTRACT §2。
> rotate 後：設新值到雲端（`wrangler secret put <NAME>`，值 file-sourced）→ redeploy → `bash secrets-archive/seal.sh` → 更新本表「上次更換」→ git commit。

## Worker runtime secrets

| Secret 名稱 | 用途（一句話） | 來源（服務/帳號） | 被誰使用（檔案/服務） | 換掉的影響範圍 | 上次更換 |
|---|---|---|---|---|---|
| `ADMIN_ACCOUNT` | `/admin/*` Basic-Auth 帳號（與 ADMIN_PASSWORD 成對驗證，2026-09-05 起取代單一 ADMIN_TOKEN） | 操作者自訂 | `src/middleware/adminAuth.ts`、`src/lib/bindings.ts`、`wrangler.jsonc secrets.required`、`.env`/`.dev.vars`（本地） | 與 ADMIN_PASSWORD 一組重設；換值後瀏覽器需重新輸入。缺值 = 部署被擋（Layer 1）+ runtime fail-fast（Layer 2） | **2026-12-26 重輪替**（修 WD-05 域 A/B 漂移：12-18 只動域 B、file-source 用後即刪，域 A 留舊值；本次帳號名保留、全程 file→file，agent 未經手明文；線上實測新對 200／舊對 401） |
| `ADMIN_PASSWORD` | `/admin/*` Basic-Auth 密碼 | 操作者自產（建議 `openssl rand -hex 24`） | 同上 | 同上（與 ADMIN_ACCOUNT 一組） | **2026-12-26 重輪替**（`openssl rand -hex 24`——舊域 A 值僅 8 字元，順補強度；餘同上，file→file，agent 未經手明文） |
| `CF_USAGE_API_TOKEN` | `GET /api/cf-usage` 對外唯讀用量 API 的靜態 Bearer token（`timingSafeEqual` 常數時間比對、fail-closed；缺值一律 401） | `openssl rand -hex 32`（操作者本機產生） | **值存放**：域 A＝`~/.config/watch-dog/usage-api-token`（操作者本機明文檔，chmod 600，repo 外——其它專案經此檔取得）＋ `.dev.vars`（seal 進 `env.7z`）；域 B＝Worker secret（`wrangler secret put CF_USAGE_API_TOKEN`，file-sourced pipe，agent 不經手明文）。**被誰用**：其它專案的 Claude Code／自動化（README「CF 用量 API」記載用法與本機檔路徑） | **輪替**：重新 `openssl rand -hex 32` → 覆寫本機檔 → `wrangler secret put CF_USAGE_API_TOKEN < 檔` → `.dev.vars` 同步＋`seal.sh` reseal → 通知消費端專案 | **2026-09-12（首次設定）** |
| `OPS_CONTROL_HOST_TOKEN`（**optional**，2026-10-19 起） | 跨服務互監：watch-dog cron 每分鐘向 ops-control（獨立 CF 帳號 `db225a4d`）POST heartbeat——watch-dog 死 → heartbeat 停滯 → ops-control 偵測離線 → Slack＋email-king 寄信通知操作者。缺值 = 靜默跳過（`.portability.toml optional_worker`，不入 `secrets.required`） | **源服務 = ops-control**（其 `HOST_TOKEN`，域 A 真源在 ops-control repo `.env`）；watch-dog 為消費方 | `src/services/crossMonitor.ts`、`src/lib/bindings.ts` OPTIONAL_BINDING_KEYS、`wrangler.jsonc [vars] OPS_CONTROL_HEARTBEAT_URL`（非機密） | **破壞性輪替**：ops-control 側改 HOST_TOKEN 會讓所有 host（含 avita）心跳 401——需雙 token 窗口或停機；兩 repo 域 B 都要 `wrangler secret put` 同步 | **2026-10-19（watch-dog 首次接入；值同 ops-control 既有 HOST_TOKEN，file-sourced pipe 自其 .env，agent 未經手明文）** |
| `TRIGGER_TOKEN`(**optional**,2026-10-24 起) | 外部引擎觸發源:rn1g VPS cron 每分鐘 POST `/api/engine/trigger`(Bearer)叫醒偵測引擎——CF cron dispatch best-effort(區域事故丟拍實測 12 分鐘)的第二觸發源。缺值 = 端點 503 fail-closed,核心哨兵不受影響(`.portability.toml optional_worker`) | **自產**(openssl rand -hex 24,file-sourced);域 A 真源 = `secrets-archive/env.7z` | `src/routes/trigger.ts`、`src/lib/bindings.ts` OPTIONAL_BINDING_KEYS、rn1g `~/.watchdog-trigger.env`(600) | 輪替兩處同步:`wrangler secret put TRIGGER_TOKEN` + rn1g env 檔;不同步 = rn1g 401(probe 失敗告警會叫,不會靜默) | **2026-10-24(首次建立)** |
| `ISSUES_INGEST_TOKEN`(**optional**,2026-10-31 起) | CF Workers Issues Automations generic webhook 的 secret——CF 以 `cf-webhook-auth` header 送達 `POST /api/ingest/issues`(異常分診入口)。缺值 = 端點 503 fail-closed,核心哨兵不受影響(`.portability.toml optional_worker`) | **自產**(openssl rand -hex 24,file-sourced);域 A 真源 = `secrets-archive/env.7z` | `src/routes/issues.ts`、`src/lib/bindings.ts` OPTIONAL_BINDING_KEYS、CF dashboard(Issues → Automations → Generic Webhook 目的地的 secret 欄) | 輪替兩處同步:`wrangler secret put ISSUES_INGEST_TOKEN` + CF dashboard 各 webhook 目的地改 secret;不同步 = CF 送 401(issue 事件丟失,不會靜默污染) | **2026-10-31(首次建立,WATCHDOG-015;已生成 file-sourced 並部署 prod + rn4g-1)** |
| `WINDMILL_TOKEN`(**optional**,2026-10-31 起) | Windmill(rn4g-1)處置車道 Bearer token(`/api/windmill/*`:pull/claim/feedback/heartbeat)。缺值 = 端點 503 fail-closed。契約見 `docs/WINDMILL-CONTRACT.md` | **自產**(openssl rand -hex 24,file-sourced);域 A 真源 = `secrets-archive/env.7z` | `src/routes/issues.ts`、`src/lib/bindings.ts` OPTIONAL_BINDING_KEYS、rn4g-1 Windmill variable store | 輪替兩處同步:`wrangler secret put WINDMILL_TOKEN` + rn4g-1 Windmill variables;不同步 = Windmill 401(其 heartbeat 停 → 5 分鐘後 DEAD 警報,不會靜默) | **2026-10-31(首次建立,WATCHDOG-015;已生成 file-sourced 並部署 prod + rn4g-1)** |
| ~~`ADMIN_TOKEN`~~（**已移除 2026-09-05**——由上兩項成對取代） | ~~`/admin` Basic-Auth 單一密碼（username 忽略）~~ | ~~自產~~ | ~~`src/middleware/adminAuth.ts` 等~~ | worker secret 已刪除；歷史部署流程見 FIX-LOG 2026-09-05 條目 | 已移除 |
| ~~`SLACK_API_TOKEN`~~（**已移除 2026-09-04**，TODO-REVIEW #7） | ~~Slack 警報發送 token 的 env fallback~~ | Slack workspace app（Bot User OAuth Token） | ~~`src/lib/bindings.ts`（trySlackApiToken）、`src/services/settings.ts`（getEnvWithFallback）~~——移除時系統**從未部署**，零部署受影響 | 現行真相源 = **D1 `settings` 表**（`/admin` 設定，`getAllSettings` 讀取），env 途徑已不存在 | env fallback 已於首次部署前移除（DB settings 值由操作者在 /admin 管理） |
| `email_api_token`（**非 Worker secret**——D1 settings，2026-09-05 起） | email 警報（critical/recovery）經 email-king gateway 寄信的 consumer token | email-king 操作者經 SSH mint（`POST /api/v1/consumers`，明文僅出現一次） | D1 `settings` 表（`/admin` → Settings → Email，遮罩顯示留空保留；`sendEmailAlert` 讀取） | 換 token 於 /admin 填新值即覆蓋；email-king 側輪替需 re-mint。gateway URL 與收件人同段設定 | 操作者於 /admin 填入（2026-09-05 功能上線） |
| `cf_accounts.api_token` ×8（**非 Worker secret**——D1 `cf_accounts` 表，2026-09-11 起） | CF 全帳號用量監控：每 30 分鐘經 GraphQL Analytics API（`/client/v4/graphql`）輪詢各帳號 D1/Workers/KV/R2 用量，60%/80% 閾值＋速率投影警示（9/7、9/11 兩次 D1 額度事故的主動預警層） | 操作者於各帳號 dash.cloudflare.com → My Profile → API Tokens mint（**Custom Token、僅 Account→Analytics: Read、單帳號 scope**，名稱 `watch-dog-usage-<label>`；值只顯示一次，存密碼管理器） | D1 `cf_accounts` 表（`/admin` → CF 用量 tab 表單管理，遮罩顯示、空欄=保留；`src/services/cfUsage.ts` 輪詢時讀取） | 單帳號 token 輪替：/admin → 該帳號 Edit → 貼新值（舊值即時失效，下輪 poll 生效）；誤設過大權限 [MUST] 到 dashboard 作廢重 mint。**值 [NEVER] 進 repo/chat/agent**（操作者經表單自貼） | 2026-09-11 功能上線；8 帳號 = 8fdbf0ee（已驗證）、c8be0aed（已驗證）、79261d85、db225a4d、cb34e1ba、272a2d60、30f134f1、7354e81a（後 6 支操作者待 mint） |

## Deploy-time shell 憑證（非 worker runtime binding，不入 `[secrets].worker`）

| 名稱 | 用途 | 來源 | 被誰使用 | 換掉的影響範圍 | 上次更換 |
|---|---|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` | wrangler CLI 部署/管理權限（deploy 時 shell 讀 `.env`） | Cloudflare dashboard → My Profile → API Tokens | `.env` → `wrangler deploy` / `wrangler secret put` / `wrangler d1` 等指令 | 換掉後所有 wrangler 部署與管理指令失效（worker runtime 不受影響）；需同步 `.env` + `seal.sh` | **2026-09-05 帳號切換**：`.env` 現為 **helperp@gmail.com** 帳號 token（操作者提供，首次部署用它完成）——prod 資源全在 helperp 帳號。舊 **paipeter** 帳號 token 的明文洩漏（`docs/plans/2026-02-02-watch-dog-sentinel.md:33`，git 歷史仍有）[MUST] 確認已於 dashboard 作廢；`env.7z` 內封存的是舊值，`.env` 切換後 [MUST] `seal.sh` re-seal（操作者，需 master 密碼） |
| `CLOUDFLARE_ACCOUNT_ID`（非機密） | wrangler 帳號定位（ID，非 secret） | Cloudflare dashboard | `.env` → wrangler CLI | 同上（與 token 一組重設） | 2026-09-05 起 = helperp 帳號 `8fdbf0eee4f313e95f30e901141d9758`（prod 所在） |

## 首次部署提醒（#14258）

全新 Worker 第一次 deploy 前不能設 secret，`wrangler.jsonc secrets.required` 會擋首次部署。流程：
暫時移除 `secrets` 區塊 → `wrangler deploy` → `wrangler secret put ADMIN_TOKEN`（值 file-sourced，見 10 §6.0）→ 加回區塊 → redeploy。

**環境前置（2026-09-04 實測驗證）**：wrangler 4.129 需 **Node.js ≥ 22**——本 dev 主機 node 20.20 跑不動任何 wrangler 指令（`wrangler types`/`deploy` 都會擋）。首次部署 [MUST] 在 node ≥ 22 環境執行。**已驗證免 sudo 方案**：user-space tarball 即可——`curl -fsSLO https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz` 解壓後 `export PATH=<dir>/bin:$PATH`，在本機實測 `wrangler --version`（4.129.0 ✓）、`wrangler types`（✓）、`wrangler deploy --dry-run`（✓ 127.60 KiB bundle、D1 binding 認得）全綠——首次部署工具鏈本機已證可用，不需 nvm/容器/sudo。部署後 runtime 為 workerd，不受主機 node 版本影響。（2026-09-05 更新：主機已升級 glibc 2.39＋node 24，wrangler CLI 與 app pool 均可直接本機執行，環境限制解除。）

**CI runner 狀態（2026-09-04 發現，操作者待辦）**：self-hosted runner 目前**離線**——CI run #1（d8a6c9c，2026-09-04 03:46 UTC）至今 queued 未被拾取。且 `make ci` 含 `npm test` → `test:app` → workerd（需 host glibc ≥ 2.32；本機 2.31）：若 runner 直接跑在這台 Ubuntu 20.04 主機，app pool 同樣跑不動，需容器化 runner（glibc 較新）或升級 runner 主機。runner 離線期間，`Run Backup` step（R2 備份所有 repo）一併停擺。pre-push hook 已加環境探測（workerd 不可執行 → 降級模式 typecheck+lint+guards，大聲標示，app pool 由 CI 補全量）。（2026-09-05 更新：主機升級後 app pool 已可本機全量執行——pre-push 實測 62/62+21/21 全綠；runner 線上與否只影響 CI 記錄補全，不再影響本機驗證能力。）

**D1 前置（2026-09-05 部署嘗試發現；同日以帳號切換解決，見下段）**：`wrangler.jsonc` 原 committed 的 `database_id 920a2626-0afb-4b2b-9324-85004aa10b49` 在 paipeter 帳號上**不存在**（API 7404）——該 id 從未對應真實 DB。paipeter 帳號 `d1 create` 又被 Free plan 額度擋（10 顆上限全屬其他專案：starview-bot-db／omni-bot-tenants-dev／topreview-demo-dev／topreview-dev-db／hotel-cms-dev-db／heartgui-db／starview-db／web-v01-db／starview-core_DB／neo-web-prod，逐顆查過皆有真實資料）。**操作者裁定改用 helperp@gmail.com 帳號**（`.env` 換值）——舊帳號端本 session 未建成任何資源，無需清理。

## 首次部署完成記錄（2026-09-05，helperp 帳號）

- **D1**：`watch-dog-db`（APAC），`database_id 2b2ec8c6-87bf-4005-98b9-56658bbda493`（已更新進 `wrangler.jsonc`）；schema 8 queries 冪等套用（4 表）。
- **Worker**：https://watch-dog.helperp.workers.dev ，cron `* * * * *` 已啟動，version `5d08ce4e-22d0-421b-8f46-7f1bbaea6c5d`（--minify 68.27 KiB）。
- **ADMIN_TOKEN**：#14258 流程設定（暫移 secrets 區塊 → deploy → secret put file-sourced → 加回）；`wrangler secret list` 確認。
- **線上驗證**：dashboard 200／`/admin` 無憑證 401／`POST /api/pulse` 無 token 401／`/api/status` 200（D1 讀路徑）；e2e 煙霧：config 註冊 → pulse → status 驗 `last_seen` 寫入／`is_stale=false` → 測試資料已 DELETE 清除（projects:0）。
- **操作者後續**：① `/admin` 設定 Slack 頻道（現為零專案零警報的安全空態；alert 鏈在 Slack token 未設時不發送）；② `env.7z` re-seal（`.env` 已切 helperp 憑證，封存內容過時）；③ 確認舊 paipeter token 已於 dashboard 作廢（洩漏 git 歷史仍在）。
