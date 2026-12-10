# 地端部署指南

適用對象：想在自己的電腦或家用伺服器上執行 ALL SET、不使用 Cloudflare 的使用者。

## 需求

|        | 最低                                                          | 建議   |
| ------ | ------------------------------------------------------------- | ------ |
| CPU    | 2 核心（x86-64 或 ARM64）                                     | 4 核心 |
| 記憶體 | 2 GB 可用                                                     | 4 GB   |
| 磁碟   | 3 GB（映像檔約 725 MB，其餘為資料與備份）                     | 10 GB  |
| 軟體   | Docker Engine 24+ 與 Docker Compose v2.24+，或 Docker Desktop | 同左   |

數字的來源與量測方式見 [TEST_REPORT.md](TEST_REPORT.md)「資源使用」。使用本機 AI 模型（Ollama）時，
請另外依模型需求準備記憶體或 GPU。

不需要：Cloudflare 帳號、Cloudflare API Token、Node.js、任何雲端服務。

## 安裝

```bash
git clone https://github.com/kcfan041/all-set-tw.git
cd all-set-tw
git checkout on-premises
docker compose up -d
```

第一次會在本機建置映像檔（實測約 4 分鐘，視網路速度而定）。之後啟動只需要幾秒。

## 首次設定

1. 取得設定權杖：

   ```bash
   docker compose logs allset
   ```

   日誌裡會有一段：

   ```text
   ================================================================
    ALL SET 首次設定
    請開啟 http://localhost:8787/onprem/setup 建立管理員帳號
    設定權杖：xxxxxxxxxxxxxxxxxxxxxxxx
   ================================================================
   ```

2. 開啟 <http://localhost:8787/onprem/setup>，輸入設定權杖，建立管理員帳號（密碼至少 12 個字元）。
3. 完成後會直接登入並進入 ALL SET。到「設定」新增銀行、信用卡、電子發票等資料來源。
4. **備份加密金鑰**（重要）：

   ```bash
   docker compose exec allset cat /secrets/config-encryption-key
   ```

   把這個值存到密碼管理器。遺失之後，已儲存的銀行連線設定無法解密。

設定權杖在建立帳號後失效。還沒建立帳號就重新啟動的話，會產生新的權杖；也可以用
`docker compose exec allset allset setup-token` 重新產生。

> 銀行帳號密碼只在登入後的網頁介面輸入。請不要寫進 `.env`、指令列、聊天訊息或任何檔案。

## 設定

所有設定都是選填。需要調整時：

```bash
cp .env.example .env
# 編輯 .env
docker compose up -d
```

### 環境變數

| 變數                                      | 預設值        | 說明                                                                         |
| ----------------------------------------- | ------------- | ---------------------------------------------------------------------------- |
| `ALLSET_BIND_ADDRESS`                     | `127.0.0.1`   | Docker 對外綁定的位址。`127.0.0.1` 表示只有本機可以連線                      |
| `ALLSET_PORT`                             | `8787`        | 對外的 port                                                                  |
| `ALLSET_PUBLIC_URL`                       | 無            | 使用者實際輸入的網址。HTTPS 反向代理後方必須設定                             |
| `ALLSET_ALLOWED_HOSTS`                    | 無            | 額外允許的主機名稱（逗號分隔）。預設只接受 `localhost`、`127.0.0.1`、`[::1]` |
| `ALLSET_TRUST_PROXY`                      | `false`       | 只在可信任的反向代理後方設為 `true`                                          |
| `ALLSET_SESSION_TTL_HOURS`                | `336`         | 登入有效時間                                                                 |
| `CONFIG_ENCRYPTION_KEY`／`_FILE`          | 自動產生      | 加密金鑰。見 [SECURITY.md](SECURITY.md)                                      |
| `GENERATED_CONFIG_ENCRYPTION_KEY`         | 無            | 從 Cloudflare `auto` 模式搬遷時填入原金鑰                                    |
| `ALLSET_ACCEPT_NEW_ENCRYPTION_KEY`        | `false`       | 金鑰確定遺失時，明確同意改用新金鑰                                           |
| `AI_PROVIDER`                             | `disabled`    | `disabled`、`ollama`、`openai`、`cloudflare`                                 |
| `AI_BASE_URL`                             | 依 provider   | OpenAI-compatible API 的網址（含 `/v1`）                                     |
| `AI_API_KEY`／`_FILE`                     | 無            | API 金鑰                                                                     |
| `AI_VISION_MODEL`                         | 無            | 驗證碼辨識用的模型（需支援圖片）                                             |
| `AI_CLASSIFICATION_MODEL`                 | 無            | 交易分類用的模型                                                             |
| `AI_TIMEOUT_MS`                           | `60000`       | 單次請求逾時                                                                 |
| `AI_CAPTCHA_ENABLED`                      | `true`        | 是否把驗證碼圖片交給模型                                                     |
| `AI_ALLOW_FINANCIAL_DATA`                 | `false`       | 是否允許把交易資料送給模型做分類                                             |
| `AI_MAX_TOKENS_PARAMETER`                 | `max_tokens`  | 部分模型需要 `max_completion_tokens`                                         |
| `AI_CLOUDFLARE_ACCOUNT_ID`                | 無            | `AI_PROVIDER=cloudflare` 時需要                                              |
| `ALLSET_TIMEZONE`                         | `Asia/Taipei` | 你的時區：每日備份的時間、瀏覽器看到的時區。舊名稱 `TZ` 仍接受               |
| `ALLSET_SCHEDULER_ENABLED`                | `true`        | 排程同步                                                                     |
| `ALLSET_SCHEDULER_INTERVAL_MINUTES`       | `10`          | 排程檢查間隔                                                                 |
| `ALLSET_BACKUP_ENABLED`                   | `true`        | 每日自動備份                                                                 |
| `ALLSET_BACKUP_HOUR`                      | `4`           | 每日備份的時間（時區依 `ALLSET_TIMEZONE`）                                   |
| `ALLSET_BACKUP_RETENTION_DAYS`            | `7`           | 自動備份保留天數                                                             |
| `ALLSET_AUTO_MIGRATE`                     | `true`        | 啟動時自動套用資料庫 migration                                               |
| `ALLSET_BROWSER_ENABLED`                  | `true`        | 內建 Chromium                                                                |
| `ALLSET_BROWSER_MAX_SESSIONS`             | `2`           | 同時開啟的瀏覽器數量上限                                                     |
| `ALLSET_BROWSER_SANDBOX`                  | `true`        | Chromium sandbox                                                             |
| `ALLSET_BROWSER_PROXY`                    | 無            | 瀏覽器使用的代理伺服器                                                       |
| `ALLSET_MCP_ENABLED`                      | `true`        | MCP 端點（仍需 OAuth 授權或存取權杖才能連線）                                |
| `ALLSET_MCP_OAUTH_ENABLED`                | `true`        | MCP 的內建 OAuth 2.1 授權伺服器                                              |
| `ALLSET_MCP_REMOTE_ENABLED`               | `false`       | 允許從 `localhost` 以外的主機名稱使用 MCP 與 OAuth                           |
| `VAPID_SUBJECT`                           | 無            | Web Push 的聯絡資訊（`mailto:` 或 `https:`）                                 |
| `ALLSET_MEMORY_LIMIT`／`ALLSET_CPU_LIMIT` | `2g`／`2`     | 容器資源上限                                                                 |
| `ALLSET_SHUTDOWN_GRACE_SECONDS`           | `25`          | 關機時等待進行中同步的秒數                                                   |

時區說明：伺服器行程固定跑在 UTC，不論你怎麼設定。上游是為 Cloudflare Workers 寫的，
那裡的行程時區就是 UTC；行程若跑在其他時區，集保與電子發票的日期會偏一天
（見 [ADR 0004](adr/0004-process-timezone-utc.md)）。`ALLSET_TIMEZONE` 只決定每日備份的時間，
以及銀行網站在瀏覽器裡看到的時區。

## AI 功能

AI 有兩個用途，預設都關閉：

| 用途                       | 傳送的資料                           | 關閉時                                   |
| -------------------------- | ------------------------------------ | ---------------------------------------- |
| 辨識銀行登入頁的圖形驗證碼 | 只有驗證碼圖片                       | 需要驗證碼的銀行只能手動同步（見下方）   |
| 交易自動分類               | 交易摘要、金額、幣別、發票賣方與品項 | 自動分類暫停；可以手動分類或使用分類規則 |

**AI 關閉時，需要驗證碼的銀行不會自動同步。** 排程同步沒有人可以輸入驗證碼，所以這些來源每一輪都會停在
「需要輸入驗證碼」，資料不會更新，直到你在網頁上手動同步並輸入驗證碼。啟動日誌會以
`onprem_captcha_manual_only` 列出受影響的來源。要讓它們自動同步，必須設定一個能辨識圖片的模型
（下面兩種方式之一）；不需要驗證碼的來源不受影響。

### 使用本機模型（Ollama，資料不離開主機）

1. 把 `compose.override.example.yaml` 的 `ollama` 段落複製到 `compose.override.yaml`。
2. 在 `.env` 設定：

   ```ini
   AI_PROVIDER=ollama
   AI_VISION_MODEL=gemma3:12b
   AI_CLASSIFICATION_MODEL=gemma3:12b
   AI_ALLOW_FINANCIAL_DATA=true
   ```

3. 啟動並下載模型：

   ```bash
   docker compose up -d
   docker compose exec ollama ollama pull gemma3:12b
   ```

模型名稱只是範例。驗證碼辨識需要支援圖片輸入的模型；辨識率與分類品質取決於你選的模型，
**這份文件沒有驗證過任何特定模型的效果**。上游在 Cloudflare 上使用的是 Gemma 4（驗證碼）與 Clef（分類）。

### 使用外部 API

```ini
AI_PROVIDER=openai
AI_BASE_URL=https://api.example.com/v1
AI_API_KEY=sk-...
AI_VISION_MODEL=...
```

只開啟驗證碼辨識時，送出的只有驗證碼圖片。若再設定 `AI_ALLOW_FINANCIAL_DATA=true` 與
`AI_CLASSIFICATION_MODEL`，你的交易摘要與金額會傳送給這個服務——請確認你接受這一點再開啟。

## 連接 AI 助理（MCP）

MCP 端點是 `http://localhost:8787/mcp`，傳輸方式為 **Streamable HTTP**。有兩種驗證方式，可以同時使用：

| 方式                         | 適合                        | 權限怎麼決定                         |
| ---------------------------- | --------------------------- | ------------------------------------ |
| **OAuth 2.1**（建議）        | 支援 OAuth 的 AI 用戶端     | 用戶端連線時開啟授權頁，由你當場決定 |
| **存取權杖**（Bearer token） | 腳本、不支援 OAuth 的用戶端 | 在帳號頁建立權杖時決定               |

兩種方式的權限都分三級，**預設只有讀取**：

| 權限             | 可以做的事                                           |
| ---------------- | ---------------------------------------------------- |
| 讀取（一律包含） | 查詢餘額、交易、發票、投資與同步狀態                 |
| 同步             | 另外可以觸發資料來源同步（會以你儲存的憑證登入銀行） |
| 寫入             | 另外可以修改分類、規則、手動記錄與資料來源設定       |

不論哪一級，AI 用戶端都讀不到你儲存的銀行帳號密碼與加密金鑰。

### 方式一：OAuth（由用戶端引導）

在支援 OAuth 的用戶端只需要填入 MCP 的網址，不需要先建立權杖。例如 Claude Code：

```bash
claude mcp add --transport http all-set http://localhost:8787/mcp
```

第一次使用時，用戶端會開啟瀏覽器：

1. 登入 ALL SET（已啟用雙重驗證的話，也要輸入驗證碼）。
2. 同意頁會顯示應用程式自稱的名稱與授權後要回到的位址。「讀取」固定包含；
   應用程式若另外要求「同步」或「寫入」，會以**未勾選**的選項出現，由你決定是否勾選。
3. 按「允許」後回到用戶端，之後就不需要再登入。

多數用戶端第一次只會要求「讀取」。之後 AI 助理嘗試同步或修改資料時，伺服器會告訴用戶端需要更多權限；
支援的用戶端會再開一次同意頁，這時才會出現「同步」或「寫入」的選項（仍然未勾選）。
不勾選就按允許、或直接關掉頁面，權限都不會增加。用戶端不支援這個流程時，改用下面的存取權杖。

存取權每小時自動更新一次；30 天沒有使用就需要重新授權。隨時可以在
<http://localhost:8787/onprem/account> 的「已授權的應用程式」撤銷，立即生效。

不需要 OAuth 時可以關閉：`ALLSET_MCP_OAUTH_ENABLED=false`（存取權杖不受影響）。

### 方式二：存取權杖

1. 登入後開啟 <http://localhost:8787/onprem/account>，建立存取權杖。預設只有讀取權限；
   需要讓 AI 助理觸發同步或修改資料時，再勾選對應的權限。權杖只顯示一次。
   建立時要再輸入一次密碼（啟用雙重驗證時還要驗證碼）；含「同步」或「寫入」權限的權杖必須設定有效期限，
   只有唯讀權杖可以不過期。
2. 在用戶端設定時帶上 `Authorization` 標頭。

Claude Code：

```bash
claude mcp add --transport http all-set http://localhost:8787/mcp \
  --header "Authorization: Bearer ast_你的權杖"
```

支援自訂標頭的用戶端（設定檔格式依用戶端而異）：

```json
{
  "mcpServers": {
    "all-set": {
      "type": "http",
      "url": "http://localhost:8787/mcp",
      "headers": { "Authorization": "Bearer ast_你的權杖" }
    }
  }
}
```

只支援 stdio 的用戶端可以透過 `mcp-remote` 之類的轉接工具：

```json
{
  "mcpServers": {
    "all-set": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://localhost:8787/mcp",
        "--header",
        "Authorization: Bearer ast_你的權杖"
      ]
    }
  }
}
```

以 curl 確認連線：

```bash
curl -s http://localhost:8787/mcp \
  -H "Authorization: Bearer ast_你的權杖" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

### 遠端的 AI 服務（預設關閉）

雲端的 AI 助理（例如 ChatGPT、claude.ai 的自訂連接器）是從它們的伺服器連到你的 MCP 端點。
**預設情況下這是不可能的**：MCP 與它的授權端點只回應 `localhost`，即使你已經為網頁介面設定了反向代理。

要開放，必須同時做到下面三件事，每一件都是你主動做的決定：

1. 讓服務可以從網際網路以 HTTPS 連線（見下方「對外存取」），並設定 `ALLSET_PUBLIC_URL`。
2. 在 `.env` 明確開啟：

   ```ini
   ALLSET_MCP_REMOTE_ENABLED=true
   ```

3. 在 AI 服務中新增連接器，網址填 `https://你的網域/mcp`，驗證方式選 OAuth。
   它會自動完成註冊，並把你帶到 ALL SET 的登入與同意頁。

開放之前請先啟用雙重驗證（見下一節）。登入頁與授權頁此時暴露在網際網路上，
你的密碼是唯一擋在別人與你的財務資料之間的東西——除非有第二個因素。

在本機取得的授權不能拿到對外網址使用，反之亦然：每個授權都綁定在它取得時的網址上。

### 驗證狀態

- 已用自動化測試驗證完整的 OAuth 流程（探索、動態註冊、PKCE、唯讀預設、token 更新與撤銷），
  並在真實瀏覽器中確認登入、同意頁與重新導向。
- 已用官方 MCP TypeScript SDK 的用戶端做互通測試（連線、自動更新、權限升級、撤銷）。
- **尚未**與實際的 AI 產品（Claude、ChatGPT、Cursor 等）連線。各家對 MCP 授權規範的實作細節不一，
  第一次連線若失敗，請先以 curl 與存取權杖確認伺服器本身正常，再回報用戶端顯示的錯誤。
- 上面列出的用戶端設定是依各用戶端的公開設定格式撰寫，沒有逐一實測。

前端「設定 → MCP」頁面的教學文字是針對 Cloudflare 寫的，在地端請以這一節為準。

## 雙重驗證

登入時除了密碼，再要求手機驗證器 App 產生的 6 位數驗證碼。預設不啟用，由你自己決定。
驗證碼完全在這台主機與你的手機上計算，不需要網路，也不經過任何第三方服務。

### 啟用

1. 登入後開啟 <http://localhost:8787/onprem/account>，進入「設定雙重驗證」，輸入目前的密碼。
2. 以驗證器 App（Google Authenticator、1Password、Aegis、Microsoft Authenticator 等）掃描 QR code；
   無法掃描時手動輸入頁面上的金鑰。
3. 輸入 App 顯示的驗證碼完成確認。
4. 畫面會顯示 10 組**備援碼**，只顯示這一次。存到密碼管理器或印出來收好。

### 之後的登入

輸入密碼後會多一個步驟要求驗證碼。拿不到驗證器時，可以輸入一組尚未用過的備援碼（每組只能用一次）。
連續輸入錯誤 5 次會鎖定 15 分鐘。

### 停用、重新產生備援碼

都在同一個頁面，需要密碼加上驗證碼（或備援碼）。

### 手機與備援碼都遺失

能進入主機的人可以停用雙重驗證，之後以密碼登入再重新設定：

```bash
docker compose exec allset allset admin disable-2fa <帳號>
```

### 注意

- 存取權杖與已授權的 OAuth 應用程式不經過登入的第二步驟（它們本身就是另一種憑證）。
  因此啟用雙重驗證時，其他瀏覽器會被登出，既有的權杖與授權預設一併撤銷；確定它們都是你自己建立的，
  可以在啟用時勾選保留。變更密碼時也是同樣的處理。
- 驗證器的密鑰以加密金鑰保護。如果你走過「金鑰遺失」流程換了新的加密金鑰，
  原本的驗證器會失效，需要以上面的指令停用後重新設定。
- 尚未以實體手機上的驗證器 App 實測掃描；QR code 的內容是標準格式，預期可用。

## 對外存取

預設只有執行 Docker 的這台電腦可以連線。要從其他裝置使用，請先理解風險：這個服務保存你的銀行憑證。

### 區域網路（HTTP）

```ini
ALLSET_BIND_ADDRESS=0.0.0.0
ALLSET_ALLOWED_HOSTS=192.168.1.20
```

區域網路上的所有裝置都能連到登入頁，且連線沒有加密。只建議在你完全信任的網路上短期使用。

### HTTPS 反向代理（建議）

維持 `ALLSET_BIND_ADDRESS=127.0.0.1`，在同一台主機上以反向代理提供 HTTPS。以 Caddy 為例
（`compose.override.example.yaml` 有對應的服務定義）：

`.env`：

```ini
ALLSET_PUBLIC_URL=https://allset.home.example
ALLSET_TRUST_PROXY=true
```

`Caddyfile`：

```caddyfile
allset.home.example {
    reverse_proxy allset:8787
}
```

設定 `ALLSET_PUBLIC_URL` 為 https 後，系統會自動使用 `Secure` cookie 並送出 HSTS。

### 從外面連回家

建議使用 VPN（WireGuard、Tailscale 等），不要把服務直接放到網際網路上。若一定要對外，請先啟用雙重驗證。
Cloudflare Tunnel 也可以使用，但那等於重新引入對 Cloudflare 的依賴，不是地端部署的必要元件。

## 日常操作

```bash
docker compose ps                         # 狀態（含健康檢查）
docker compose logs -f allset             # 日誌
docker compose exec allset allset status  # migration、Queue、排程、備份概況
docker compose stop allset                # 停止（會等進行中的同步收尾，最多 60 秒）
docker compose up -d                      # 啟動
```

管理指令（`docker compose exec allset allset <指令>`）：

| 指令                                                   | 用途                                      |
| ------------------------------------------------------ | ----------------------------------------- |
| `status`                                               | 整體狀態                                  |
| `browser-check`                                        | 實際啟動一次 Chromium，確認可用           |
| `admin passwd <帳號>`                                  | 重設管理員密碼（忘記密碼時使用）          |
| `admin disable-2fa <帳號>`                             | 停用雙重驗證（驗證器與備援碼都遺失時）    |
| `admin create <帳號>`                                  | 建立另一個管理員                          |
| `token create <名稱> [--scope sync,write] [--days 90]` | 建立 API／MCP 權杖                        |
| `token list`、`token revoke <id>`                      | 管理權杖                                  |
| `backup [標籤]`、`backup list`、`backup verify <名稱>` | 備份                                      |
| `restore <名稱>`                                       | 還原（需先停止服務）                      |
| `migrate`、`migrate status`                            | 資料庫 migration                          |
| `import-d1 <dump.sql>`                                 | 匯入 Cloudflare D1 的資料（需先停止服務） |
| `redact`                                               | 遮蔽日誌中的敏感資訊（讀取標準輸入）      |

重設密碼的範例（密碼由標準輸入讀取，不會出現在指令列或 shell 歷史）：

```bash
docker compose exec allset allset admin passwd admin
```

## 回補更早的交易（試作，只有國泰世華）

同步固定只抓最近 3 個月。國泰世華的臺幣存款明細可以回補到網銀提供的「近 1 年」：

```bash
docker compose exec allset allset backup before-backfill
docker compose exec allset allset backfill request cathaybk
# 到網頁對國泰世華按一次手動同步（需要驗證碼時照平常的流程輸入）
docker compose exec allset allset backfill status
```

要補到一年以前，加上起日（其餘步驟相同）：

```bash
docker compose exec allset allset backfill request cathaybk --from 2019-01-01
```

這會先查近 1 年，再以同一個查詢為範本往前分段查到指定日期。**分段查詢沒有用真實帳戶測試過**：
銀行不接受時會停在那一段，較新的資料照常寫入，`backfill status` 的 `history` 會顯示實際補到的日期
（`coveredFrom`）與停止原因（`stopReason`）。補回來的舊交易在活動頁的月份選單裡可以直接選到。

回補結案後，存款的淨值走勢會自動往回延伸到最早的交易。之前已經補過交易的話，執行一次：

```bash
docker compose exec allset allset backfill balances cathaybk
```

它用每筆交易的交易後餘額回推每日餘額；只要有一天對不上銀行的餘額就不寫入，並回報 `balance_mismatch`。
更早的走勢只包含這個帳戶，其他帳戶在第一次同步以前沒有資料。

- 請求只生效一次，資料寫入後自動結案；排程同步不受影響。`allset backfill cancel cathaybk` 可以取消。
- 已經同步過的交易不會重複。
- 信用卡帳單、外幣與貸款不在範圍內。
- **這個功能沒有用真實帳戶測試過。** 請以 `backfill status` 顯示的筆數與最早日期對照網銀畫面；
  同步以「找不到指定帳號或期間」或「期間不符」失敗時不會寫入任何資料，請回報訊息。
  細節見 [ADR 0005](adr/0005-one-shot-history-backfill.md)。

## 備份與還原

### 備份了什麼

| 內容                           | 位置                                    | 包含在 `allset backup` |
| ------------------------------ | --------------------------------------- | ---------------------- |
| 金融資料、加密後的銀行連線設定 | `allset-data` volume：`app.sqlite`      | 是                     |
| 管理員帳號、API 權杖、Queue    | `allset-data` volume：`platform.sqlite` | 是                     |
| 加密金鑰、推播金鑰             | `allset-secrets` volume                 | **否**，需另外保管     |

每天自動備份一次（預設台灣時間 04:00 之後的第一個整點），保留 7 天，存放在 `allset-data` volume 的
`backups/` 內。這可以防止誤操作與資料損毀，但**防不了整個 volume 或硬碟損壞**——請定期把備份複製到別處。

### 手動備份並複製到主機

```bash
docker compose exec allset allset backup before-upgrade
docker compose exec allset allset backup list
docker compose cp allset:/data/backups ./allset-backups
```

備份可以在服務執行中進行，取得的是交易一致的快照。

### 還原

```bash
docker compose exec allset allset backup list          # 找出要還原的備份名稱
docker compose stop allset
docker compose run --rm allset allset restore <備份名稱>
docker compose up -d
```

還原前會驗證備份的雜湊與 SQLite 完整性。目前的資料庫不會被刪除，而是移到
`backups/replaced-<時間>/`，還原結果不如預期時可以再搬回來。備份若來自較舊的版本，
啟動時會自動套用較新的 migration。

從主機上的備份還原到全新的環境：

```bash
docker compose up -d && docker compose stop allset     # 建立 volume
docker compose cp ./allset-backups/<備份名稱> allset:/data/backups/<備份名稱>
docker compose run --rm allset allset restore <備份名稱> --force
# 把原本的加密金鑰放回去（見下）
docker compose up -d
```

### 金鑰的備份與還原

```bash
# 備份
docker compose exec allset cat /secrets/config-encryption-key
# 還原到新環境：在 .env 設定
CONFIG_ENCRYPTION_KEY=<原本的金鑰>
```

## 升級

1. 備份：`docker compose exec allset allset backup before-upgrade`
2. 取得新版程式碼（`on-premises` 分支）。分支如何跟進上游見 [UPSTREAM_SYNC.md](UPSTREAM_SYNC.md)。
3. 重建並啟動：

   ```bash
   git pull
   docker compose up -d --build
   ```

4. 確認：`docker compose ps` 顯示 `healthy`，`docker compose exec allset allset status` 沒有待套用的 migration。

升級時發生的事：資料與金鑰在 volume 內，不受映像檔更換影響。啟動時若有新的 migration，會先在
`backups/` 留下 `pre-migration-*.sqlite` 快照，再逐一套用；任何一個失敗就 rollback 並停止啟動，
資料庫維持在升級前的狀態。

想自己控制 migration 的時機：設定 `ALLSET_AUTO_MIGRATE=false`，升級後服務會拒絕啟動並提示，
此時執行 `docker compose run --rm allset allset migrate`。

只想更新 Chromium 與系統套件的安全修補（程式碼不變）：

```bash
docker compose build --pull --no-cache
docker compose up -d
```

## 版本回退

回退需要兩樣東西：**升級前的映像檔**與**升級前的資料庫**。

映像檔：從舊的 commit 重新建置不保證得到相同的映像檔（系統套件與 Chromium 會是建置當下的版本），
所以升級前先把目前的映像檔另外標記起來：

```bash
# 升級前
docker tag all-set-tw-onprem:local all-set-tw-onprem:before-$(date +%Y%m%d)
docker compose exec allset allset backup before-upgrade
```

資料庫：migration 只會往前，沒有反向的 migration。回退到舊版程式時，資料庫也必須回到當時的狀態。

```bash
# 回退
docker compose stop allset
ALLSET_IMAGE_TAG=before-20261210 docker compose run --rm --no-deps allset allset restore <升級前的備份名稱>
ALLSET_IMAGE_TAG=before-20261210 docker compose up -d --no-build
```

確定要停留在舊版時，把 `ALLSET_IMAGE_TAG` 寫進 `.env`。沒有保留舊映像檔時，才退而求其次從舊的 commit 重新建置
（`git checkout <commit> && docker compose build`）。

需要同一個 commit 每次都建出相同系統套件的映像檔時，可以在建置時固定套件來源的時間點：
`ALLSET_DEBIAN_SNAPSHOT=20261201T000000Z docker compose build`。這會停在那個時間點的 Chromium，
不會再取得安全更新，只適合用來重現舊版，不建議當成日常設定。映像檔內的 `/usr/share/allset-packages.txt`
記錄實際安裝的套件版本。這個選項尚未實際建置驗證。

若升級過程套用了 migration，`backups/` 內的 `pre-migration-<時間>.sqlite` 就是升級前的 `app.sqlite`。
它是單一檔案而不是完整的備份目錄，還原方式是停止服務後直接覆蓋：

```bash
docker compose run --rm allset sh -c 'cp /data/backups/pre-migration-<時間>.sqlite /data/app.sqlite && rm -f /data/app.sqlite-wal /data/app.sqlite-shm'
```

回退會遺失升級之後才寫入的資料（重新同步通常可以補回銀行端的資料；手動記錄的項目無法補回）。

## 從 Cloudflare 版搬遷

前提：你有原本部署的 D1 資料庫存取權，以及原本的加密金鑰。

1. 在原本的專案目錄匯出 D1：

   ```bash
   npx wrangler d1 export <資料庫名稱> --remote --output=allset-d1.sql
   ```

2. 在地端的**全新**環境匯入（資料庫必須是空的）：

   ```bash
   docker compose up -d && docker compose stop allset
   docker compose run --rm allset sh -c 'rm -f /data/app.sqlite /data/app.sqlite-wal /data/app.sqlite-shm'
   docker compose cp ./allset-d1.sql allset:/data/allset-d1.sql
   docker compose run --rm allset allset import-d1 /data/allset-d1.sql
   docker compose run --rm allset rm /data/allset-d1.sql
   ```

   第二行會刪除剛建立的空資料庫；請確定這是全新的環境。

3. 在 `.env` 提供原本的金鑰（二擇一）：

   ```ini
   CONFIG_ENCRYPTION_KEY=<原本的 CONFIG_ENCRYPTION_KEY>
   # 或者，原部署使用 CONFIG_ENCRYPTION_KEY=auto 時：
   GENERATED_CONFIG_ENCRYPTION_KEY=<原本的值>
   ```

   Cloudflare 的 secret 設定後無法再讀出。如果你當初沒有另外保存，金鑰等同遺失，
   請依 [SECURITY.md](SECURITY.md)「金鑰遺失」處理（資料保留，重新輸入各家銀行的帳密）。

4. `docker compose up -d`，再做首次設定（管理員帳號不在 D1 內，需要重新建立）。

匯入後，銀行看到的連線來源會從 Cloudflare 的機房變成你的網路，部分銀行可能要求重新驗證裝置或簡訊。

**驗證狀態：** 上面的步驟已在 Docker 內以**合成的** SQL 傾印檔完整操作過一次（匯入、沒有原金鑰時拒絕啟動、提供原金鑰後資料與連線設定可用），見 [TEST_REPORT.md](TEST_REPORT.md)。「真實的 `wrangler d1 export` 輸出檔」沒有實測過——開發過程沒有 Cloudflare 帳號。列為人工驗收項目。

如果提供的金鑰不是原本那一把，服務會拒絕啟動並說明原因，不會帶著錯誤的金鑰運作。

## 瀏覽器 sandbox

內建的 Chromium 以 sandbox 模式執行，依賴 `compose.yaml` 套用的 seccomp 設定。啟動後日誌會出現
`onprem_browser_ready`；隨時可以用 `docker compose exec allset allset browser-check` 重測。

如果日誌顯示 Chromium 無法啟動，且訊息提到 sandbox 或 namespace：

- 確認是以 `docker compose` 啟動（`docker run` 不會自動套用 seccomp 設定）。
- 部分主機會限制非特權 user namespace（核心參數或 AppArmor／SELinux 設定）。Ubuntu 24.04 的 Docker Engine 在預設設定下實測可用；若你的主機不行，可以放寬這項限制，
  或在 `.env` 設定 `ALLSET_BROWSER_SANDBOX=false`。後者會降低隔離程度，請先閱讀
  [SECURITY.md](SECURITY.md)「瀏覽器隔離」。

不需要瀏覽器的資料來源（電子發票、集保、中國信託、王道、新光、兆豐、將來、聯邦）不受影響。

## 平台支援

| 平台                                             | 狀態                                                                                                             |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Docker Desktop for Windows（WSL2，x86-64）       | 已驗證：建置、啟動、全部驗證情境                                                                                 |
| Linux x86-64（Docker Engine）                    | 已驗證：Ubuntu 24.04（GitHub Actions runner）上建置、啟動、容器強化檢查與 sandbox 瀏覽器檢測通過。其他發行版未測 |
| Linux ARM64                                      | 映像檔可建置並啟動（見 TEST_REPORT）；在模擬器下執行，未在實機驗證                                               |
| Docker Desktop for macOS（Apple Silicon／Intel） | 未驗證                                                                                                           |

## 疑難排解

| 現象                                                   | 處理                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| 開啟網頁顯示 `This host name is not allowed`           | 你用的不是 `localhost`。把主機名稱或 IP 加到 `ALLSET_ALLOWED_HOSTS`                |
| 啟動失敗：找不到加密金鑰，或金鑰無法解開既有的連線設定 | 見 [SECURITY.md](SECURITY.md)「金鑰遺失」                                          |
| 登入一直失敗後被鎖定                                   | 等 15 分鐘，或 `allset admin passwd <帳號>` 重設密碼                               |
| 忘記管理員密碼                                         | `docker compose exec allset allset admin passwd <帳號>`                            |
| 寫入操作回 403 `Cross-site request rejected`           | 經由反向代理時，確認代理有保留 `Host` 標頭並設定 `ALLSET_PUBLIC_URL`               |
| 同步顯示瀏覽器忙碌                                     | 同時進行的瀏覽器同步已達上限，稍後會自動重試；可調高 `ALLSET_BROWSER_MAX_SESSIONS` |
| 同步顯示驗證碼辨識服務無法使用                         | AI 未啟用。到該資料來源的同步畫面手動輸入驗證碼，或設定 AI provider                |
| 容器不斷重啟                                           | `docker compose logs allset` 的最後幾行會說明原因                                  |
