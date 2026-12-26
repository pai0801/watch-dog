# Backlog — watch-dog 改進項

> 操作與維護的滾動待辦。實案驅動：每項附日期與證據，修畢劃記。

## 2026-09-05 接入 email-king 實測暴露（ek-dev / ek-gateway 兩 project）

### WD-01 [P1] ✅ 修畢 2026-09-05（不再附 self 模板）—— enroll.sh 不應為每個 client project 建立 `self` check

- **實案**：接入 ek-dev／ek-gateway 時，`enroll.sh`（經 `/admin/projects/new`）為每個新
  project 自動附加 `self`（Self Health）check——但 client 只會脈搏自己的 checks
  （如 `jobs`），`self` 永遠無脈搏 → 6 分鐘後判 DEAD → **每接入一個服務就預約一條
  Slack critical 誤報迴圈**（實測兩 project 各一條；操作者最終以
  `wrangler d1 execute watch-dog-db --remote "DELETE FROM checks WHERE id IN ('ek-dev:self','ek-gateway:self')"`
  收尾，2026-09-05）。
- **修法建議**：`enroll.sh`／`/admin/projects/new` 不再附 self 模板——自我監控掛在
  watch-dog 自己的 project 上即可（README 的 Self-Monitoring 語意），client project
  的 checks 完全由 client 的 `PUT /api/config` 宣告。
- **清理**：既有 project 的殘留 `self` check 需一次性清理（手動 D1 或小腳本）。
- **驗收**：新接入一個 project（enroll → config PUT → pulse）全流程零 DEAD 誤報。

### WD-02 [P2] ✅ 修畢 2026-09-05（雙方向皆上：`checks_replace` 整組取代＋`monitor` 入 config API）—— 客戶端 API 缺 check 管理面（config 無刪除語意、monitor 不在 API 上）

- **實案**：同日，WD-01 的 `self` check 無法經 API 移除——`PUT /api/config` 只 upsert
  （payload 未列出的 check 原樣保留），`monitor`（暫停監控、照收 pulse）僅 admin UI
  可勾、不在 API 文件面，最終只能 D1 直攻。
- **修法建議**（擇一或並行）：
  - config PUT 支援整組取代語意（如 `checks_replace: true`，宣告式——與
    client-guide「先 config 再 pulse」的心智模型一致，client 的 checks 清單即真相）；或
  - check 條目開放 `monitor` 欄位（0 = 收 pulse 不警報）入 API 面。
- **安全考量**：刪除／停用僅影響自身 project（project token 已限定），無跨 project 面；
  整組取代語意需在文件強調「漏列即刪」的危險邊。
- **驗收**：client 能以 API 完整表達「這個 project 有哪些 checks、各自是否監控」，
  不再需要 D1 直攻或 admin UI。

### WD-03 [P2] ✅ 修畢 2026-09-05（JSON → 415 fail-loud，六個表單端點全上 guard；設定不再被清空）—— admin settings POST 對 JSON body 靜默存空值（2026-09-05 啟用 email 警報實測）

- **實案**：`POST /admin/settings/email` 帶 `content-type: application/json` 送 JSON body →
  回 200「saved!」但**存入三欄全空**（handler 走表單解析，JSON 被 ignores；測試信因此
  報 not configured）。操作者改 form-urlencoded 才真的存入。
- **修法建議**：`content-type: application/json` 時要嘛解析 JSON、要嘛 415 fail-loud——
  「成功回應 + 靜默空值」是最壞組合（文件面的 curl 範例也應標明 form 格式與
  `X-Requested-With: XMLHttpRequest` 必帶——本輪實測 403→補 header 才過）。

### WD-04 [P2] ✅ 修畢 2026-12-26（F1–F6 全數落地；F1 採審查檔替代方案「鮮明標註」而非搬移 §4；F6 agent 指示塊連結查證後 §1 原已有、無需重複）—— README 客戶端接入資訊充分性審查（6 項缺口）

- **實案**：審查 `README.md`「客戶端接入」是否足以讓 client 單檔自助接入；結論為
  happy path 夠用，但 §1「這一段就是全部」不成立。完整判斷、證據（行號／對照
  `docs/client-guide.md`、`docs/api.md`、程式碼）與驗收條件見
  [`docs/readme-client-onboarding-review.md`](readme-client-onboarding-review.md)。
- **修法建議**（依優先序）：F1 把 §4 操作者 runbook 移出 Client Onboarding；F2 補
  §2 check 參數 clamp 與 `checks_replace` 漏列即刪警告；F4+F3 整理 §5（1 分鐘自節流
  vs 直接設 interval 的判斷規則、PUT/DELETE 範例、secret 遺失與 20 條/tick 限制）；
  F5+F6 補 error pulse 與零星語意。
- **驗收**：Client Onboarding 內每個可執行指令都只需 client token 即可跑通；只看 README
  能正確設 check／排程間隔並安全使用 `checks_replace`。
- **處置（2026-12-26）**：README §1 引導語改為「§1–§3 即全部」＋ 補 `WATCHDOG_PROJECT`=
  `project_id` 一致性提醒；§4 標題改「僅操作者——client 可略過」（未搬移段落，避免 runbook
  在 usage.md 重複一份）；§2 補參數表（clamp 值＝src/routes/api.ts 實測）＋
  `checks_replace` 漏列即刪警告；§3 補 `status:"error"` 主動上報；§5a 補 PUT/DELETE curl
  與「錯誤與限制」段（400/409/secret 遺失/20 條 per tick）；§5b 補 retry 重用時間戳提醒；
  §5c 開頭改為「直接註冊 vs 1 分鐘自節流」決策規則，消除與 §5a 的互斥指示。§6 原文已
  載明接入由操作者完成，未改。驗證：`npm run test:guards` 全綠（D16/D36/D37 過）。

### WD-05 [P2] ✅ 修畢 2026-12-26（重輪替同步域 A+B；12-18 新值不可復原——file-source 用後即刪＋域 B 讀不回）—— ADMIN 憑證域 A／域 B 漂移（12-18 輪替未同步本地與封存）

- **實案**：2026-12-18 ADMIN_ACCOUNT/ADMIN_PASSWORD 輪替（392927f）只更新了域 B
  （`wrangler secret put`）與 SECRETS.md 文字記錄；本機 `.env`/`.dev.vars` 自 12-13 seal
  後未變（`seal.sh --check` seal-sync OK＋逐檔 hash 比對證實）——域 A `env.7z` 仍是
  **輪替前**的舊值。本地 dev 自洽不受影響，但 fresh-clone 從域 A 重建會還原舊密碼，
  違反「域 A＝可重建真源」語意（10-SECRETS-CONTRACT）。
- **修法**（操作者親做，涉及明文值）：把 12-18 新值對（密碼管理器）寫入 `.env` 與
  `.dev.vars` → `bash secrets-archive/seal.sh` → commit＋push。
- **驗收**：重跑 `seal.sh --check` OK；從域 A restore 後的 `.dev.vars` ADMIN 對與
  prod wrangler 一致（操作者以 Basic Auth 實測 `/admin`）。
- **處置（2026-12-26）**：12-18 新值不可復原（`~/.config/watch-dog/admin-*.new` 用後即刪、
  wrangler secret 讀不回、pass store 空）→ 改重輪替：帳號名保留現值（file→file 抽出，agent
  未看值）、密碼 `openssl rand -hex 24`（舊值僅 8 字元，順補強度）→ 寫入 `.env`/`.dev.vars` →
  `wrangler secret put` 域 B（同操作者 12-18 型式）→ 線上實測：新對 200／舊對 401／無認證
  401 → SECRETS.md＋portability `last_rotated` 同步 → `seal.sh` reseal＋commit。**操作者待辦：
  密碼管理器更新新密碼**（需時讀 `.dev.vars` 或 restore 域 A）。
