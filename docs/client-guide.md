# Watch-Dog 客戶端接入指南（Client Guide）

> **這份文件是「要被 watch-dog 監控的專案」的單一入口**——給維護者與 AI agent 讀。
> 操作者（管理 watch-dog 本身）請讀 [usage.md](usage.md)；完整 API 規格見 [api.md](api.md)。

## 服務地址

- **Watch-Dog URL**: `https://watch-dog.helperp.workers.dev`
- 公開狀態頁（免認證）: `https://watch-dog.helperp.workers.dev/api/status`

## 一句話理解

Watch-Dog 是 **dead-man's switch**：你的服務固定發 pulse（心跳），**pulse 停了 = 服務死了 → Slack 警報**。它不主動探活你的服務——「沒收到訊號」本身就是警報。

## 30 秒接入（最小閉環）

> **前提**：操作者已在 `/admin` 建立 project 並把 token 交給你（註冊不開放自助——見下方 Token 說明）。

```bash
# 1) 定義你的 checks（project 已由操作者建立；token 是你的專案身分）
curl -X PUT "https://watch-dog.helperp.workers.dev/api/config" \
  -H "Authorization: Bearer YOUR_PROJECT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"my-service","display_name":"我的服務","checks":[{"name":"heartbeat","type":"heartbeat","interval":300,"grace":60}]}'

# 2) 每輪工作完成時發 pulse（一行就夠）
curl -X POST "https://watch-dog.helperp.workers.dev/api/pulse" \
  -H "Authorization: Bearer YOUR_PROJECT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"check_name":"heartbeat","status":"ok"}' --max-time 5
```

**heartbeat check 的判死規則**：`(last_seen + interval + grace) < now` 由每分鐘 cron 掃描——超過 `interval + grace` 秒沒收到 pulse 就標 DEAD 並發 critical 警報。之後恢复發 pulse 會觸發 recovery 通知。

> 新註冊的 heartbeat check 以註冊時間初始化 `last_seen`，第一個判死窗口從註冊起算——不會在首個 pulse 前就被判 DEAD；更新既有 check 不重設 `last_seen`（不掩蓋失聯）。

## Token 與認證

| 事項 | 說明 |
|---|---|
| 認證方式 | `Authorization: Bearer {project_token}`（**僅此一途**，舊 `X-Project-Token` header 已移除） |
| Token 取得 | 向操作者索取（操作者跑 `scripts/enroll.sh <project-id>` 一行完成：生 token、建 project、印出 env 三行，記錄於其本地 `docs/tokens.local.md`）。**註冊不開放自助**——`PUT /api/config` 對未知 project 回 404，防止陌生人建立 check 打警報進 Slack |
| Token 保管 | 至少 16 字元隨機值；放環境變數 / 該專案的 secrets 管理，[NEVER] commit 進 repo |
| 401 vs 403 | 401 = 沒帶 token；403 = token 不對（或與 project 不符） |

## Check 參數（誠實版——含實際 clamp）

| 參數 | 說明 | 預設 | **實際接受範圍** |
|---|---|---|---|
| `type` | `heartbeat`（定期心跳，會判死）或 `event`（只在回報 error 時警報，不判死） | — | 二選一，其他值靜默跳過 |
| `interval` | 心跳間隔（秒） | 300 | **clamp 10–604800**（最長 7 天，對齊 scheduler hub；長週期任務如 10 分鐘 cron 可設 600） |
| `grace` | 寬限期（秒） | 60 | **clamp 0–3600** |
| `threshold` | 連續失敗幾次才警報 | 1 | **固定 1**（clamp 1–1——目前任何值都等效 1） |
| `cooldown` | 同一 check 兩次警報的最小間隔（秒）；`>0` 時覆蓋全局靜默期 | 900 | **clamp 0–900**（0 = 用全局靜默期） |
| `monitor` | 1 = 監控（預設）、0 = 照收 pulse 但不警報——可在 config API 直接設，省略 = 保留現值 | 1 | 0 或 1 |

**整組取代語意（`checks_replace: true`）**：config payload 加這個頂層旗標時，**未列在 `checks` 裡的該 project 既有 check（含其 logs）會被刪除**——「client 的 checks 清單即真相」的宣告式模型。⚠️ **漏列即刪**：partial 清單 + replace = 清掉沒寫的，送出前確認清單是完整的。回應的 `checks_deleted` 會告訴你刪了幾個。預設（不加旗標）仍是純 upsert——未列出的保留。

> ⚠️ 兩個容易踩的行為：(1) config 裡**無效的 check 條目會被靜默跳過**——以回應的 `checks_registered` 數為準；(2) pulse 一個**未註冊**的 `check_name` 會得到 404——先 config 再 pulse。

## 警報層級 → Slack 頻道路由

| 層級 | 觸發 | 頻道 |
|---|---|---|
| **critical** | heartbeat 判死（pulse 停了） | critical channel |
| **warning** | pulse 回報 `status: "error"`（且過靜默期） | warning channel |
| **recovery**（success） | 從 DEAD/ERROR 恢復 | success channel |

維護模式（maintenance）期間該 project 所有警報靜音。

## 範例

### Shell（cron / batch 腳本——艦隊最常用）

```bash
#!/bin/bash
WD_URL="https://watch-dog.helperp.workers.dev"
WD_TOKEN="${WATCHDOG_TOKEN:?set WATCHDOG_TOKEN in env}"

START=$(date +%s)
your_backup_command_here; EXIT_CODE=$?
LATENCY=$(( $(date +%s) - START ))

STATUS=$([ $EXIT_CODE -eq 0 ] && echo ok || echo error)
curl -X POST "$WD_URL/api/pulse" \
  -H "Authorization: Bearer $WD_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"check_name\":\"backup\",\"status\":\"$STATUS\",\"latency\":$LATENCY}" \
  --max-time 5 >/dev/null 2>&1 || true
```

放在 cron job / CI step 的**最後**——pulse = 「這輪工作完成了」。腳本靜默死亡（crontab 壞、機器重啟沒回、卡死）＝ pulse 停 ＝ 警報。這正是 heartbeat 比「檢查 process 活著」更準的地方。

### Node.js / TypeScript（Worker / 常駐服務）

```typescript
// utils/watchdog.ts
const BASE_URL = 'https://watch-dog.helperp.workers.dev';

export class WatchDog {
  constructor(
    private token: string,
    private projectId: string,
    private displayName: string,
  ) {}

  /** 服務啟動時註冊（project_id / display_name 是 API 必填欄位） */
  register(checks: Array<Record<string, unknown>>) {
    return fetch(`${BASE_URL}/api/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: this.projectId, display_name: this.displayName, checks }),
    }).catch(() => {}); // 監控不得拖垮主流程
  }

  pulse(checkName: string, status: 'ok' | 'error' = 'ok', message = 'OK', latency = 0) {
    return fetch(`${BASE_URL}/api/pulse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ check_name: checkName, status, message, latency }),
    }).catch(() => {});
  }
}
```

### Python（bot / 排程）

```python
# utils/watchdog.py
import requests, threading

class WatchDogClient:
    BASE_URL = "https://watch-dog.helperp.workers.dev"

    def __init__(self, token: str, project_id: str, display_name: str):
        self.headers = {"Authorization": f"Bearer {token}"}
        self.project_id = project_id
        self.display_name = display_name

    def register_checks(self, checks: list):
        payload = {"project_id": self.project_id, "display_name": self.display_name, "checks": checks}
        threading.Thread(target=self._put, args=("/api/config", payload), daemon=True).start()

    def pulse(self, check_name: str, status="ok", message="OK", latency=0):
        payload = {"check_name": check_name, "status": status, "message": str(message), "latency": latency}
        threading.Thread(target=self._post, args=("/api/pulse", payload), daemon=True).start()

    def _put(self, path, payload):
        try: requests.put(self.BASE_URL + path, json=payload, headers=self.headers, timeout=10)
        except Exception: pass  # 監控不得拖垮主流程

    def _post(self, path, payload):
        try: requests.post(self.BASE_URL + path, json=payload, headers=self.headers, timeout=5)
        except Exception: pass
```

## 給 client repo 的 AI agent：貼進你的 CLAUDE.md

```markdown
## Watch-Dog 心跳接入（已完成/待接入）
- 服務: https://watch-dog.helperp.workers.dev
- Token: 環境變數 WATCHDOG_TOKEN（向操作者索取；secrets 管理勿 commit）
- 註冊: project 由操作者於 /admin 建立（closed registration）；啟動時 PUT /api/config 定義 checks（Bearer；body 含 project_id/display_name/checks；未知 project 回 404）
- 心跳: 每輪工作完成後 POST /api/pulse {"check_name":"...","status":"ok"}
- 判死: interval+grace 秒內無 pulse → Slack critical；恢復 → success 通知
- 監控故障 [MUST NOT] 影響主流程：pulse 失敗靜默（timeout 5s、catch-all）
```

## 維護模式（排程維護時靜音）

```bash
curl -X POST "https://watch-dog.helperp.workers.dev/api/maintenance/my-service" \
  -H "Authorization: Bearer YOUR_PROJECT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"enabled":true,"duration":3600}'
```

## 驗證你的接入

```bash
# 公開、免認證——pulse 之後 last_seen 應更新、is_stale 應為 false
curl -s https://watch-dog.helperp.workers.dev/api/status/my-service | jq
```

## 故障排查

| 症狀 | 檢查 |
|---|---|
| pulse 回 401 | 沒帶 `Authorization: Bearer` header |
| pulse 回 403 | token 錯 / 與 project 不符（`project_id` 有指定時兩者必須一致） |
| pulse/config 回 404 | project 或 check 不存在——project 要操作者在 `/admin` 建立；check 先 `PUT /api/config`（看 `checks_registered` 是否如預期） |
| config 回 200 但 check 沒出現 | 該條目無效被靜默跳過（type 不合法 / name 空值）——比對 `checks_registered` |
| 沒收到 Slack 警報 | check 是否被 admin 暫停（monitor=0）？project 是否在維護模式？是否仍在 cooldown/靜默期？ |
| 一直誤報 DEAD | `interval` 設得比實際發 pulse 週期短——interval 要 ≈ 你的發送週期、grace 吸收抖動 |

## 接收排程觸發（scheduler hub）

watch-dog 到期會對你的 callback_url 發：

- Method: `POST`，`Content-Type: application/json`
- Header: `X-Schedule-Signature: t=<fired_at>,v1=<hex>`，其中
  `v1 = HMAC-SHA256(secret, "<fired_at>.<schedule_id>.<scheduled_at>")`
- Body: `{"schedule_id": 7, "scheduled_at": 1760000000, "fired_at": 1760000001}`

回 `2xx` 即 ack；其他（或 10s timeout）記一次失敗。**fire 前已推進下週期**——失敗等
滿一個 interval 才會再試，你不會被重錘；註冊時 `retry_count: 1` 可加一次當場重試
（重試重用同一簽名時間戳——驗收新鮮度窗口建議 ≥ 60 秒）。

### 驗簽（防偽造/重放，務必做）

```js
export async function verifySchedule(request, secret) {
  const m = (request.headers.get('X-Schedule-Signature') ?? '').match(/^t=(\d+),v1=([0-9a-f]{64})$/);
  if (!m) return false;
  const [, t, v1] = m;
  const body = await request.json(); // { schedule_id, scheduled_at, fired_at }
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${body.schedule_id}.${body.scheduled_at}`));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const fresh = Math.abs(Date.now() / 1000 - Number(t)) < 300; // 5 分鐘新鮮度
  return fresh && hex === v1;
}
```

### 高精度 pattern（dumb ticker 的正確用法）

CF cron tick 本身有延遲。需要「每 10 分鐘跑一次、誤差別太大」時：註冊
`interval_minutes: 1`，你的 handler 自己持久化 last-run 時間、`now - last >= 600` 才
執行事件——漏 tick 下次喚醒自動補，drift 不累積（用 body 的 `fired_at` 算 elapsed）。

### 失敗語義（註冊時自選，hub 永不替你決定）

- `retry_count`：0（預設）或 1（失敗當場補一次）。
- `alert_after_failures`：0（預設 off）或 N——連敗**跨越** N 時 watch-dog 發 Slack
  warning 給操作者；成功歸零。**沒有自動暫停**——你的排程永遠不會被 hub 靜默停掉。
- `paused`：你自己設的維護窗（PUT `{"paused":1}`），回復同樣自助。

## Issues 異常收集（CF Worker 專案零代碼接入）

你的專案是 Cloudflare Worker 的話，異常（uncaught exception / 5xx /
`console.error`）由 CF Workers Issues 自動捕捉聚合；操作者在 CF dashboard
設一次 Generic Webhook Automations 指向 watch-dog 即完成接入（步驟見
[README §6](../README.md#6可選issues-異常收集你的-worker-異常-log-自動進分診佇列)）。
之後：issue 開啟 → Slack 警報 + 進 Windmill 自動處置佇列；解決 → 自動關單；
復發 → 新 episode 重進佇列。人類入口：`/issues` 待處理觀察頁。

### 可貼進你專案 README/CLAUDE.md 的指示塊

```markdown
> **異常 log 去向**：本服務是 Cloudflare Worker——uncaught exception / 5xx /
> console.error 由 CF Workers Issues 捕捉，經 watch-dog 收集分診
> （https://watch-dog.helperp.workers.dev，觀察頁 /issues），
> 由 Windmill（rn4g-1）依 docs/WINDMILL-CONTRACT.md 契約自動處置
> （prod 部署級動作只開 PR，人工 merge）。
> 接入/設定問題見 watch-dog repo README「Issues 收集器」段（SSoT）。
> 想讓特定錯誤進分診佇列：直接 console.error（或讓它拋出）即可，不必自建 log 管道。
```

## Log 分級與掛號指引（WATCHDOG-016，2026-10-31 起）

你的服務有四種把「值得處理的 log」送進分診佇列的方式，**先分級、再選通道**：

| 情境 | 通道 | 動作 |
|---|---|---|
| 未處理錯誤（該拋就拋） | CF Issues（來源 A） | 讓它拋——CF 自動捕捉，零代碼（需 operator 設過 Automations webhook） |
| 錯誤被接住但該記錄 | CF Issues（來源 A） | `console.error(err)`——CF 抓 |
| **Handled error 有降級後果**（fallback 回 200 但功能受損） | **掛號 API（來源 B）** | 見下方 |
| **業務異常**（回 200 但行為不對：漏單、資料未寫入、上游持續失敗） | **掛號 API（來源 B）** | 見下方 |
| 純 info / 偵錯訊息 | 不進 watch-dog | 留在自己的 logs |

### 掛號 API（來源 B：服務自評分級的主動上報）

```bash
curl -X POST https://watch-dog.helperp.workers.dev/api/issues/report \
  -H "Authorization: Bearer $WATCHDOG_TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"上游金流 timeout，已降級為人工確認","severity":"warning","fingerprint":"my-service:payment-timeout","check_name":"payment","message":"第 3 次重試後放棄，order_id=..."}' --max-time 5
```

- `severity`：`warning`（預設，進 warning 頻道）｜`critical`（進 critical 頻道＋email——留給「客人受損/資料不一致」級）
- `fingerprint`：**去重鍵，服務端自訂**。同一 fingerprint 重複掛號會被吸收（不重警報、不開新單）；
  resolved 之後同鍵再掛 = 復發，自動開新 episode 重進佇列。缺省 = `report:{project_id}:{title}`
- `check_name`（選填）：服務內的子系統名，診斷關聯用
- 掛進去的 issue 與 CF Issues 同一個佇列：Windmill 認領（⚓）→ 分級處置 → 觀察頁 `/issues` 可見

### 服務端紀律（[MUST]）

1. **先聚合再掛號**：同款錯誤一天噴 300 次，服務端自己 throttle（如同款 5 分鐘最多掛一次），
   不要 raw 轟——watch-dog 會去重，但濫用會洗版觀察頁的 last_seen 與 audit trail。
2. **分級誠實**：`critical` 是「現在有東西壞了需要人看」，不是「這個 log 我覺得重要」。
   拿不準就用 `warning`。
3. **handled error 要先有降級動作才掛號**：fallback 成功且無後果的，`console.error` 就夠；
   有後果（功能受損/需人工補救）才掛號，message 寫清楚後果是什麼。
4. **毒丸/隔離類判準**（email-king 實戰淬煉，2026-10-31）：**永久丟失外部進來的
   資料 → 掛**（客人回信、unsubscribe 事件、進件資料——資料本體不見了）；
   **只丟內部統計/analytics 面 → 不掛**（open/click 事件、指標漏記——不影響資料本體）。
5. **寧缺勿濫**：分級誠實優先於覆蓋數——一個 repo 沒有符合的點就 0 接點，
   不要為了「有接」硬撒（ek-collector 就是 0 接點的正確案例）。
