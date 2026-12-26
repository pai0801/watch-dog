# README 客戶端接入資訊充分性審查

> 日期：2026-12-26 · 範圍：`README.md`「客戶端接入（Client Onboarding）」§1–§6 與 scheduler hub 相關段落
> 性質：**只評不改**——本檔為後續 session 的處置依據，未更動任何程式或文件。
> **處置 2026-12-26**：F1–F6 已全數處理（F1 採本檔建議的替代方案「鮮明標註」而非搬移 §4；
> F6 第三點——agent 指示塊連結——查證後 §1 引導語原有，無需重複）。詳 backlog WD-04。
> 對照基準：`docs/client-guide.md`、`docs/api.md`、`src/routes/schedules.ts`、`src/services/scheduler.ts`、`src/db.sql`

## 結論

**happy path 夠用，但 README 自稱「這一段就是全部」（`README.md:17`）並不成立。**

若 client 會被引導讀 `docs/client-guide.md`，資訊是完整且一致的；若期待**只看 README 就能自助接入**，目前有 6 個缺口，其中 4 個會實際造成誤操作或無所適從。建議按下方 P1→P3 處理。

## 已具備的優點（保留，勿重寫）

- 三大功能表與方向（你→watch-dog / watch-dog→你 / CF→watch-dog）一眼看懂
- §1 token 三行 env、封閉註冊說明；§2 `PUT /api/config`、§3 `POST /api/pulse` 為可直接貼的 curl，附判死規則與 `/api/status/:projectId` 驗證
- §5 cron 觸發給了 `interval_minutes` 範圍（1–10080，預設 60）、POST payload、可貼的 HMAC 驗簽 JS、高精度 1 分鐘＋目標端節流範例
- 結尾 API 端點表、文件導覽表、給 CF usage 的 agent 指示塊均清楚

## 缺口清單

### F1 [P1] §4 操作者 runbook 混在 Client Onboarding 內，且「這一段就是全部」承諾不實

- **證據**：`README.md:17` 寫「你是要被監控的服務？這一段就是全部」；但 `README.md:57-84` 的 Email 警報 runbook 要 client 從 VPS 抓 `API_SECRET_TOKEN`、讀 `.dev.vars` 的 `ADMIN_ACCOUNT`/`ADMIN_PASSWORD`，並打 `/admin/settings/email`。§6 的 Issues 接入（`README.md:164-190`）同樣需操作者在 CF dashboard 設定。
- **風險**：client 誤以為自己要持有操作者憑證或執行 admin 端設定；也讓「全部」這句話失去可信度。
- **建議**：把 §4 移出 Client Onboarding（改列於操作者文件 `docs/usage.md` 或鮮明標註「僅操作者」）；§6 開頭標明「接入動作由操作者完成，client 零代碼」；§1 引導語改為「最小閉環看這段，完整契約見 `docs/client-guide.md`」。
- **驗收**：Client Onboarding 章節內每一個可執行指令，client 拿自己的 `WATCHDOG_TOKEN` 都能跑通，不需要 admin/Basic Auth/VPS SSH。

### F2 [P1] §2 check 參數缺關鍵行為，client 可能誤刪 check 或設出永遠判死的間隔

- **證據**：`README.md:38-46` 只給單範例 `{"name":"main","type":"heartbeat","interval":300,"grace":60}`，未說明：`type` 為 `heartbeat` / `event` 二選一；`interval` 實際 **clamp 10–300 秒**（預設 300）、`grace` **clamp 0–60 秒**（預設 60）；`threshold` 固定 1、`cooldown` clamp 0–900；`monitor`（0=照收不警報）；`checks_replace: true` 的**漏列即刪**語意；以及未註冊 `check_name` 發 pulse 會 404（詳 `docs/client-guide.md:44-57`）。
- **風險**：client 以 `interval: 3600` 設每小時心跳但被 clamp 成 300 秒 → 每 6 分鐘誤報 DEAD；加 `checks_replace` 卻只列部分 check → 靜默刪掉其它 check。
- **建議**：在 §2 補一張濃縮參數表（型別 / 預設 / 實際 clamp）與 `checks_replace` 警告框，或明確導向 `docs/client-guide.md` 的「Check 參數（誠實版）」區塊並重複最關鍵的兩條（clamp、漏列即刪）。
- **驗收**：只看 README 的 client 能正確設出每 5 分鐘 / 每 10 分鐘心跳，且知道 `checks_replace` 的危險邊。

### F3 [P2] §5 scheduler 缺 PUT / DELETE 可貼範例與關鍵失敗語意

- **證據**：`README.md:98-108` 只有 `POST /api/schedules` 與 `GET /api/schedules?project_id=` 範例；`paused` 表格寫 `PUT {"paused":1}` 但沒給目標 URL。未列：`PUT` / `DELETE /api/schedules/:id?project_id=...` 完整寫法；`interval_minutes` 非數字 400、callback_url 非 https 400、同名 409；**secret 只在建立回應出現一次，遺失只能砍掉重註冊**（`docs/api.md:436-438`）；每 tick 最多 20 條 due schedule（Free plan subrequest 上限，`src/services/scheduler.ts:60`）。
- **風險**：client 不會改間隔／暫停／刪除，或遺失 secret 後以為能查回來。
- **建議**：補 2–3 行 PUT/DELETE curl；在 5a 表格下補「錯誤與限制」小段（409 / 400 / secret 遺失 / 20 條 per tick），指向 `docs/api.md` 完整錯誤碼。
- **驗收**：client 能僅凭 README 完成註冊 → 改間隔 → 暫停 → 恢復 → 刪除，並知道 secret 保存責任。

### F4 [P2] §5a 與 §5c 對「設 10 分鐘」的建議互相衝突，缺判斷界線

- **證據**：`README.md:108` 與 §5a 允許直接註冊 `interval_minutes: 1–10080`（含 10）；`README.md:139-145` §5c 又寫「要每 10 分鐘跑一次時，**不要註冊** `interval_minutes: 10`，而是註冊 `1` 自行節流」，只在 `README.md:164` 補一句「粗粒度任務（每小時報表、每天清理）直接註冊對應 interval 即可」。
- **風險**：client 卡在「我的 10 分鐘任務到底該設 10 還是 1」；文件自身 contradictory，降低信任。
- **建議**：給明確決策規則，例如「能否容忍 CF cron 漏/延一拍就整段延後一個 interval？能 → 直接設對應 `interval_minutes`（適合 ≥30 分或容忍延遲）；不能 → 註冊 1 分鐘＋目標端以 `fired_at` 自算 elapsed」。§5c 開頭改成這個規則的應用例，而非 Absolutist「不要註冊 10」。
- **驗收**：§5a 與 §5c 不再出現互斥指示，且 1 分鐘 / 10 分鐘 / 每小時三種需求都有明確對應建議。

### F5 [P3] §3 pulse 只示範 `status: "ok"`

- **證據**：`README.md:48-54` 只有 `{"check_name":"main","status":"ok"}`；未提 `status: "error"` + `message` 會走 warning Slack 頻道（`docs/client-guide.md:59-67`）。
- **風險**：client 以為 watchdog 只能報心跳，不用來主動上報 handled error／業務異常。
- **建議**：§3 補一句「工作失敗可發 `{"check_name":"main","status":"error","message":"..."}` → warning 頻道（不判死）」，並連結 `docs/client-guide.md` 的 Log 分級與掛號指引。

### F6 [P3] 零星語意缺漏

- `WATCHDOG_PROJECT` 環境變數須與各 API payload 的 `project_id` 一致，README 未明講（`README.md:25-36`）。
- 5b 驗簽範例用 5 分鐘新鮮度，但未提 `retry_count: 1` 會重用同一個簽名時間戳（`docs/client-guide.md:233` 有提）；若 client 自行縮緊新鮮度 window，重試會被誤拒。
- `docs/client-guide.md` 的「給 client repo 的 AI agent：貼進你的 CLAUDE.md」指示塊是 README 完全沒有的高價值資產，可在 §1 或 Usage 段加一行連結。

## 建議處理順序

1. F1（受眾分離，改動最小、立即消除矛盾）
2. F2（補 check 參數與 `checks_replace` 警告，避免真實誤報／誤刪）
3. F4 + F3（scheduler 章節一次整理：決策規則、PUT/DELETE、錯誤與限制）
4. F5 + F6（小而可選的補充）

> 處理時機：由後續 session 排程；本檔僅為審查判斷，不構成程式碼改動。
