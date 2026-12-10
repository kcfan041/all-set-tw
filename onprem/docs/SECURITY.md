# 安全性分析

這份文件說明地端版在拿掉 Cloudflare 之後，如何保護金融資料與銀行憑證，以及哪些風險仍然存在。

## 威脅模型

保護對象：銀行帳號密碼與 session、交易與資產資料、加密金鑰。

預設的部署情境：個人電腦或家用伺服器，服務只綁定本機 loopback。考慮的對手：

| 對手                                                | 能力                                                      | 主要防線                                               |
| --------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------ |
| 惡意網站（使用者用同一台電腦瀏覽）                  | 讓瀏覽器對 `localhost:8787` 發請求（CSRF、DNS rebinding） | Host 檢查、同源檢查、`SameSite` cookie、必須登入       |
| 區域網路上的其他裝置                                | 嘗試連線到服務                                            | 預設只綁 127.0.0.1；開放後仍須登入                     |
| 拿到資料庫備份的人                                  | 讀取 `app.sqlite`                                         | 憑證以金鑰加密，金鑰不在備份內                         |
| 被入侵的銀行頁面或惡意內容                          | 在 Chromium 分頁內執行程式碼                              | Chromium sandbox、非 root、無 capability、唯讀檔案系統 |
| 連上 MCP 的 AI 助理（含被 prompt injection 影響的） | 呼叫 MCP 工具                                             | token 預設唯讀、權限分級、憑證永不回傳                 |
| 閱讀日誌的人或工具                                  | 看到日誌內容                                              | 上游不記錄憑證；輸出前再做遮蔽                         |

不在範圍內：已取得主機 root 權限或可以讀取 secrets volume 的人。到了那一步，任何自架軟體都無法保護資料。

## 移除 Cloudflare Access 之後

Cloudflare 上，Access 在 Worker 之前擋下所有未登入的請求。地端由主機層（`onprem/src/http/host.ts`）
負責同一件事，原則是**預設拒絕**。

### 檢查過的端點

上游的路由分三類，全部在驗證之後：

| 路徑             | 上游的保護                | 地端                                                               |
| ---------------- | ------------------------- | ------------------------------------------------------------------ |
| `/api/*`         | `accessMiddleware`        | 主機層驗證 + 上游 `accessMiddleware`（改用 `ONPREM_AUTH`）再驗一次 |
| `/mcp`           | `accessMiddleware`        | 同上；另外只接受 Bearer token 或已登入的 session                   |
| 其餘（靜態資源） | Access 在 Worker 之前擋下 | 主機層驗證。上游程式碼本身對靜態資源沒有檢查，所以這一層是必要的   |

例外（不需登入，且不含任何使用者資料）：`/onprem/health`、`/onprem/login`、`/onprem/setup`
（只在尚無管理員時）、PWA manifest 與圖示。

測試：`onprem/tests/host.test.ts`「未登入無法存取任何 API、MCP 或前端檔案」。

### 兩層驗證

主機層通過後，會把請求上的 `Cf-Access-Jwt-Assertion` 換成自己簽發的短效憑證
（HMAC-SHA256，金鑰每次啟動隨機產生、只在記憶體，有效 10 分鐘）。上游的 `accessMiddleware`
再用 `env.ONPREM_AUTH` 驗一次。這樣做的原因：

- 即使主機層的路由判斷有疏漏，沒有有效憑證的請求仍然進不了 `/api`。
- MCP 工具在 Worker 內部呼叫 `/api` 時只轉送這個標頭；token 的權限限制因此也套用在內部呼叫上。
- 用戶端送來的同名標頭一律先移除，無法偽造（測試：「用戶端無法偽造主機層的內部憑證」）。

`LOCAL_DEV_MODE`（上游給本機開發用的略過登入開關）在地端**不使用**，也不建議設定。

### 帳號與 session

- 首次設定需要**設定權杖**：寫在容器日誌與 secrets volume，只有能讀到這兩處的人可以建立管理員。
  避免服務被誤開到區域網路時，由第一個連進來的人搶先建立帳號。建立後權杖立即失效。
- 密碼：scrypt（N=32768, r=8, p=1），每個密碼獨立的 salt。最少 12 個字元。
- 登入失敗：同一帳號或同一來源位址 15 分鐘內失敗 5 次即鎖定 15 分鐘，紀錄存在資料庫，重啟不會清除。
- Session：256 位元隨機值，資料庫只存 SHA-256。Cookie 為 `HttpOnly`、`SameSite=Lax`；
  HTTPS 下加上 `Secure` 與 `__Host-` 前綴。預設 14 天到期。變更密碼會登出所有瀏覽器。
- 沒有「預設帳號密碼」。

### 雙重驗證

- 選用的 TOTP（RFC 6238）加一次性備援碼，使用者自行啟用或停用。細節見 [ADR 0003](adr/0003-totp-two-factor-login.md)。
- TOTP 密鑰以加密金鑰衍生的子金鑰（HKDF）做 AES-256-GCM 加密；備援碼只存雜湊。備份不含金鑰，所以只拿到備份算不出驗證碼。
- 密碼正確但尚未通過第二步驟時不建立 session；此時無法存取 API，也無法替 MCP 用戶端授權。
- 同一個時間步的驗證碼只接受一次；第二步驟的失敗與密碼失敗共用鎖定計數。
- 救援：能進入主機的人可以執行 `allset admin disable-2fa <帳號>`。

### CSRF 與 DNS rebinding

- 以 cookie 驗證的寫入請求（非 GET／HEAD／OPTIONS）必須帶有與 `Host` 相同的 `Origin`（或 `Referer`）。
  兩者都沒有的請求不放行。
- 只回應允許的 `Host`：預設 `localhost`、`127.0.0.1`、`[::1]`。其他主機名稱要明確加入
  `ALLSET_ALLOWED_HOSTS` 或 `ALLSET_PUBLIC_URL`。這擋下 DNS rebinding（惡意網站把自己的網域解析到 127.0.0.1）。
- 以 Bearer token 驗證的請求不需要同源檢查：瀏覽器不會自動附上它。

### 其他網頁安全項目

| 風險              | 處理                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| XSS               | 前端為 Svelte（預設跳脫）。地端新增的頁面不含 JavaScript，動態內容全部跳脫，並有 `default-src 'none'` 的 CSP |
| SQL injection     | 上游一律使用參數化查詢與 Drizzle；地端新增的 SQL 也全部參數化                                                |
| SSRF              | 上游的出口代發物件有目的地允許清單。AI 與代理的網址只能由環境變數設定，不接受來自請求的值                    |
| Session hijacking | `HttpOnly` cookie、HTTPS 下 `Secure`、資料庫只存雜湊                                                         |
| Open redirect     | 登入後的 `next` 只接受站內相對路徑                                                                           |
| Clickjacking      | `X-Frame-Options: DENY`                                                                                      |
| 快取洩漏          | `/api` 與 `/mcp` 回應 `Cache-Control: no-store`                                                              |
| 路徑穿越          | 靜態檔伺服器拒絕離開網站目錄的路徑（有測試）                                                                 |

## 憑證與金鑰

### 加密方式（沿用上游，未修改）

銀行連線設定以 AES-256-GCM 加密後存入 `connector_settings.encrypted_config`
（`apps/worker/src/platform/crypto.ts`）。金鑰由 `CONFIG_ENCRYPTION_KEY` 的 SHA-256 導出，每次加密使用隨機 IV。
地端沒有設計任何新的加密方式；金鑰格式與上游相容，因此可以沿用 Cloudflare 上的金鑰與資料。

### 金鑰存放

| 來源（優先順序）                              | 適用情境                                 |
| --------------------------------------------- | ---------------------------------------- |
| `CONFIG_ENCRYPTION_KEY_FILE`（Docker secret） | 想自行管理金鑰                           |
| `CONFIG_ENCRYPTION_KEY` 環境變數              | 同上；或從 Cloudflare 搬遷               |
| `GENERATED_CONFIG_ENCRYPTION_KEY`             | 從使用 `auto` 模式的 Cloudflare 部署搬遷 |
| `/secrets/config-encryption-key`              | 預設：第一次啟動時以 CSPRNG 產生         |

- 沒有內建的預設金鑰。每個部署的金鑰都不同（有測試）。
- 金鑰與資料庫在**不同的 volume**。`ALLSET_DATA_DIR` 與 `ALLSET_SECRETS_DIR` 設成同一個目錄會拒絕啟動。
- 金鑰檔權限 0600，目錄 0700，擁有者為容器內的非 root 使用者。
- 備份不包含金鑰。

### 金鑰遺失

資料庫已有加密資料但找不到金鑰時，服務**拒絕啟動**並說明原因，不會自動產生新金鑰。

啟動時還會確認金鑰與資料相符：金鑰無法解開資料庫內任何一筆連線設定時同樣拒絕啟動
（例如還原了備份卻帶錯金鑰）。這避免新舊設定以不同的金鑰並存。

復原方式：

1. 找回原金鑰（secrets volume 的備份、密碼管理器），放回 `/secrets/config-encryption-key` 或以環境變數提供。
2. 金鑰確定找不回來：交易、發票、資產等資料都還在（它們沒有加密），只有各家銀行的連線設定無法再使用。
   可以明確同意改用一把新金鑰：

   ```bash
   # 帶著這個變數啟動；等到至少重新連結一個資料來源之後再拿掉
   ALLSET_ACCEPT_NEW_ENCRYPTION_KEY=true docker compose up -d
   ```

   也可以把 `ALLSET_ACCEPT_NEW_ENCRYPTION_KEY=true` 寫進 `.env`。以 `docker compose config | grep ACCEPT`
   可以確認變數有傳進容器。（這份文件較早的版本給了同一個指令，但當時 `compose.yaml` 沒有把這個變數
   傳進容器，指令實際上沒有作用；已修正並加入 CI 檢查。）

   啟動後到「設定」把每一個資料來源**解除連結**（保留資料），再重新輸入帳密。
   在那之前，這些來源的同步會因為無法解密而失敗；其餘功能正常。
   這個流程本身已有測試涵蓋（預設拒絕、明確同意後才產生新金鑰），但「以新金鑰解除連結再重新連線」
   的完整操作尚未以真實資料演練。

### 金鑰備份建議

第一次啟動後，把金鑰另外存一份到密碼管理器：

```bash
docker compose exec allset cat /secrets/config-encryption-key
```

金鑰與資料庫備份請分開存放。兩者放在一起，加密就失去意義。

## 瀏覽器隔離

Chromium 會載入銀行網站的內容，是整個系統中攻擊面最大的元件。

- **Chromium sandbox 保持啟用**（不使用 `--no-sandbox`）。sandbox 需要建立 user namespace，
  Docker 預設的 seccomp 設定不允許，所以 `compose.yaml` 套用 `onprem/docker/seccomp-chromium.json`：
  Docker 官方預設設定，額外放行 `clone`、`unshare`、`setns`、`chroot` 四個系統呼叫，其餘不變。
- 容器本身：非 root（uid 1000）、`cap_drop: ALL`、`no-new-privileges`、唯讀根檔案系統。
  已在執行中的容器確認 `CapEff = 0`、`NoNewPrivs = 1`、`Seccomp = 2`。
- 每個 session 使用獨立的暫存設定檔，放在 tmpfs；session 結束即刪除，不寫入磁碟。
- 關閉背景連線與遙測（元件更新、同步、當機回報、metrics）。
- 啟動時會實際開一次瀏覽器並在日誌回報結果；`allset browser-check` 可隨時重測。

**取捨：** 放行這四個系統呼叫，會讓容器內的程序可以建立 user namespace，核心的攻擊面比 Docker
預設值稍大。相對地，它讓 Chromium 的 sandbox 得以運作——沒有 sandbox 時，一個被攻破的分頁可以直接讀取
同一個使用者擁有的資料庫與金鑰。兩害相權，保留 sandbox 比較安全。

**sandbox 無法使用的主機：** 主機若限制非特權 user namespace（核心參數、AppArmor 或 SELinux），
Chromium 會啟動失敗，日誌會提示。可以調整主機設定，或明確設定 `ALLSET_BROWSER_SANDBOX=false`。
後者會在每次啟動時留下警告；這是使用者明確做出的選擇，不是預設值。
實測可用的環境：Docker Desktop（WSL2）與 Ubuntu 24.04 的 Docker Engine。其他發行版未測，
見 [COMPATIBILITY_MATRIX.md](COMPATIBILITY_MATRIX.md)。

## AI 與 MCP

### AI provider

- 預設 `AI_PROVIDER=disabled`：不連線到任何模型。
- 驗證碼辨識只傳送驗證碼圖片。
- 交易分類會傳送交易日期、金額、幣別、摘要、交易對象與對應發票的賣方與品項。
  這些是財務資料，所以另外受 `AI_ALLOW_FINANCIAL_DATA` 管制，預設 false。
- 兩種呼叫都**不包含**銀行帳密、session、Cookie、OTP 或金鑰——上游根本沒有把這些交給 AI 的程式路徑，
  地端的 binding 也只接受這兩種請求格式（有測試檢查送出的內容）。
- AI provider 回應的錯誤內容不會被讀取或記錄（可能回顯送出的資料）。

### MCP

- 端點需要 OAuth 2.1 的 access token（內建授權伺服器，見 [ADR 0002](adr/0002-builtin-oauth-for-mcp.md)）或手動建立的存取權杖。
  兩者都只顯示或傳送一次，資料庫只存雜湊。
- OAuth：只接受 Authorization Code + PKCE（S256）；授權碼 60 秒、access token 1 小時、refresh token 30 天且每次使用就換新。
  已換過的 refresh token 或已用過的授權碼再次出現時，整個授權作廢。token 綁定在取得時的 `/mcp` 網址上，不能用來呼叫 `/api`。
- 用戶端註冊不需要驗證（MCP 用戶端依賴動態註冊），但註冊本身不授予任何權限：
  仍然要已登入的使用者在同意頁按下允許。redirect URI 只接受 https、loopback 或原生應用程式的自訂 scheme。
- 同意頁上「同步」與「寫入」預設不勾選；用戶端沒有要求的權限即使竄改表單也不會授予。
- **遠端存取預設關閉**：`/mcp` 與所有 OAuth 端點只回應 loopback 的主機名稱，
  必須設定 `ALLSET_MCP_REMOTE_ENABLED=true` 才會對其他主機名稱開放。
- 權限分三級，預設只有第一級：

  | Scope              | 可以做的事                                                     |
  | ------------------ | -------------------------------------------------------------- |
  | `read`（一律包含） | 查詢工具、`query_api`（GET）                                   |
  | `sync`             | 另外可觸發同步（`sync_sources`）                               |
  | `write`            | 另外可使用 `call_api`、`record_manual_transactions` 等寫入工具 |

  權限在上游的 `accessMiddleware` 層依 HTTP 方法與路徑判斷，MCP 工具內部轉呼叫 `/api` 時同樣受限。

- MCP 與 API **無法讀取已儲存的憑證**：上游的設定端點只回傳是否已設定，不回傳內容（有測試）。
  擁有 `write` 權限的 token 可以**覆寫**連線設定，這與網頁介面的能力相同。
- **Prompt injection：** 交易摘要、發票品項、商家名稱都是外部文字，可能包含針對 AI 助理的指令。
  地端的緩解措施是限制 token 的能力：唯讀 token 即使被誤導，也無法寫入、觸發同步或取得憑證。
  建議日常使用唯讀 token，需要寫入時再另外建立短效 token。
- 預設只有本機可以連到 MCP。要讓遠端的 AI 服務連線，必須由使用者自行設定反向代理與 HTTPS。
- `ALLSET_MCP_ENABLED=false` 可完全關閉端點。

## 日誌

- 上游的原則是不記錄憑證與金融內容（例如瀏覽器診斷只回報主機名稱與路徑）。這部分沒有修改。
- 地端在輸出前再做一層遮蔽（`onprem/src/logging/redact.ts`）：已知的機密值（金鑰、API key）逐字替換；
  Bearer token、Cookie、JWT、密碼欄位、身分證字號、10 位以上的數字、Email、長十六進位字串以 pattern 遮蔽。
- 要把日誌交給別人或 AI 工具分析前，可以再過一次：

  ```bash
  docker compose logs allset | docker compose exec -T allset allset redact > allset-redacted.log
  ```

  遮蔽是 pattern 比對，不保證涵蓋所有情況。**交出去之前請自己看過一遍。**

## 備份

- 備份檔（`/data/backups/`）包含全部金融資料與加密後的連線設定，權限與資料庫相同。
- 不包含加密金鑰：只拿到備份的人無法解開銀行憑證，但可以讀取交易資料。備份檔請當作機密處理。
- 還原前會驗證 SHA-256 與 SQLite 完整性；被竄改或損毀的備份會被拒絕。

## 更新

- 映像檔由本機原始碼建置，不會在啟動時抓取任何程式碼。基底映像檔以 digest 固定，npm 相依以 lockfile 固定。
- 上游的 `sync-upstream` GitHub workflow 與 Workers Builds 自動更新機制**與地端無關**：
  它們只影響 Cloudflare 部署。地端的版本就是你建置時 checkout 的那個 commit。
- 更新流程（先在 `on-premises` 分支合併並跑過測試，再重建）見 [UPSTREAM_SYNC.md](UPSTREAM_SYNC.md)。
- 安裝 `onprem/` 的相依時使用 `--ignore-scripts`，不執行第三方套件的安裝腳本。

## 相依套件

地端新增的執行期相依只有 `better-sqlite3` 與 `@hono/node-server`；`onprem/` 的 `npm audit --omit=dev` 回報 0 個弱點。

上游的 lockfile（2026-12-07）含開發工具共回報 19 個；只看執行期相依（`npm audit --omit=dev`）是 12 個
（2 moderate、10 high）。下表逐一看它們在**地端**是否構成風險。判斷依據是「這個套件有沒有被打包進
`server.mjs`」以及「上游實際呼叫了哪些功能」；這是程式碼層級的判讀，不是滲透測試。

| 套件（已安裝版本）                                                                                           | 回報的問題                                              | 在地端                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@puppeteer/browsers`、`extract-zip`、`proxy-agent`、`pac-proxy-agent`、`get-uri`、`basic-ftp`、`ip-address` | 解壓縮路徑穿越、FTP 解析與 IPv6 解析的 DoS              | **不受影響**：這些屬於 Puppeteer 自行下載瀏覽器與代理的程式路徑，沒有被打包進 `server.mjs`。地端的 Chromium 來自系統套件                                |
| `ws`                                                                                                         | 自動回應 pong 造成記憶體耗盡                            | **不受影響**：有被打包，但只有 Puppeteer 的 Node 傳輸層會用到；上游與地端都走 binding 的傳輸層，連到 Chromium 的是 Node 內建的 `WebSocket`              |
| `hono` 4.13.9                                                                                                | `serveStatic` 重複解碼路徑；`mount()` 可繞過 middleware | **不受影響**：上游沒有使用這兩個功能（靜態檔由地端自己的伺服器提供）。另外，所有請求在到達 Hono 之前就已經過主機層驗證                                  |
| `node-forge` 1.4.0                                                                                           | ASN.1 OID 編碼、`forge.http` 的 Cookie 處理、TLS client | **影響有限**：上游只用雜湊、對稱加密與 RSA 公鑰運算（中國信託、彰化銀行、電子發票），沒有使用 `forge.http` 與 `forge.tls`。沒有進一步追查各個公鑰的來源 |
| `zod` 4.6.5                                                                                                  | 驗證超大集合時耗盡記憶體                                | **影響有限**：可以送出請求的只有已登入的管理員或持有 token 的用戶端；結果是自己的服務被拖慢。對外開放時風險較高                                         |

結論：沒有發現可以在預設部署（只綁 loopback、需要登入）下被未授權者利用的項目。
這些都是上游的相依，修正方式是在上游升級套件；地端不修改根目錄的 lockfile，
所以要等上游更新後再合併（或向上游回報）。`@cloudflare/puppeteer` 的修正版本是 2.x，屬於主要版本升級，
升級後需要重跑 `browser.test.ts`。

## 開發與正式環境隔離

**不要讓正式環境與開發用的 AI agent 共用同一個 Docker engine。** 能操作 Docker engine 的程式
（包含在這台電腦上執行的開發用 agent）可以讀取該 engine 上所有的 volume——也就是正式環境的資料庫與加密金鑰。
Compose project 與 volume 名稱的區隔只能防止誤用，擋不住有意的讀取。建議：

- 正式環境部署在另一台主機，或至少另一個 Docker context／虛擬機。
- 做不到時，在開發用 agent 工作期間不要讓它有 Docker 的存取權，或接受這個風險。
- 本專案的開發過程沒有建立過正式環境的 project（`all-set`），也沒有讀取過它的 volume；
  自動化驗證只使用名稱帶有 `verify`、`slimcheck` 之類的暫時 project，結束後連同 volume 移除。

- `compose.yaml`（project `all-set`）與 `compose.dev.yaml`（project `all-set-dev`）使用不同的
  volume、port 與映像檔 tag，金鑰各自產生。
- 開發與自動化測試只使用虛構資料與 mock；測試以暫存目錄建立資料庫與金鑰，結束即刪除。
- 本專案的開發過程沒有使用任何真實的銀行帳密、Cloudflare 帳號或正式環境金鑰。

## 安全審查後的修正（2026-12-10）

一次外部審查指出的問題與處理方式。每一項都有回歸測試（`onprem/tests/hardening.test.ts`、
`timezone.test.ts`、`queue-scheduler.test.ts`）或 CI 檢查。

| 問題                                                                    | 處理                                                                                                                               |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 行程時區設為 Asia/Taipei，上游以 UTC 為前提，集保與電子發票的日期偏一天 | 行程固定跑在 UTC；使用者的時區改由 `ALLSET_TIMEZONE` 傳入，只用於備份時間與瀏覽器。見 [ADR 0004](adr/0004-process-timezone-utc.md) |
| 登入後的 `next` 可以用 `/%09/evil.example` 導到外部網站                 | 含控制字元或反斜線的一律拒絕；其餘實際解析後確認沒有離開本站                                                                       |
| 遠端 MCP 的開關只檢查 Host 標頭                                         | 另外要求連線來源是本機（loopback 或容器的預設閘道），且請求不帶任何代理標頭。殘餘風險見下表                                        |
| 改密碼或啟用雙重驗證後，API 權杖與 OAuth 授權仍有效                     | 預設一併撤銷（可勾選保留）；啟用雙重驗證時同時登出其他瀏覽器；CLI 的 `admin passwd` 也會撤銷                                       |
| 已登入的 session 就能建立永不過期的寫入權杖                             | 建立權杖要重新輸入密碼（與驗證碼）；含同步或寫入權限的權杖必須有期限                                                               |
| 文件裡的金鑰復原指令沒有作用                                            | `compose.yaml` 現在會把變數傳進容器；CI 檢查                                                                                       |
| Chromium 繼承伺服器的環境變數                                           | 改為只傳入允許清單內的變數（PATH、HOME、語系、顯示環境），另外設定使用者的時區                                                     |
| 一次資料庫錯誤可能讓佇列永久停擺，健康檢查偵測不到                      | 迴圈攔下所有錯誤並退避重試；連續失敗或停止前進時健康檢查回報異常                                                                   |
| AI 關閉時，需要驗證碼的銀行無法排程同步                                 | 這是設計上的限制（沒有人可以輸入驗證碼）。改為明確告知：啟動日誌列出受影響的來源，文件說明                                         |
| 金鑰與備份可能落在 repository 目錄而沒有被忽略                          | `.gitignore` 排除預設的資料、金鑰、備份位置與 SQLite 檔案                                                                          |
| 映像檔建置不可重現，回滾不可靠                                          | 映像檔標籤可設定，文件改為「升級前保留舊映像檔」；提供選用的套件快照固定；映像檔記錄套件版本                                       |
| 正式環境與開發用 agent 共用 Docker engine                               | 無法以程式解決；見上方「開發與正式環境隔離」                                                                                       |

## 已知的安全限制

| 項目                            | 說明                                                                                                                                                                                                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 雙重驗證是選用的，且不抗釣魚    | 預設不啟用；TOTP 可以被即時轉送的釣魚頁面騙走。WebAuthn／Passkey 尚未支援（見 [ADR 0003](adr/0003-totp-two-factor-login.md)）                                                                                                                                         |
| 沒有 OIDC                       | 單一管理員帳號模型；尚未整合外部身分提供者                                                                                                                                                                                                                            |
| 資料庫本身未加密                | 只有連線設定加密，交易資料是明文 SQLite。需要時請使用磁碟加密                                                                                                                                                                                                         |
| 遠端 MCP 關閉時的本機判斷有死角 | 在 Docker Desktop（Windows／macOS）上，從區域網路連進來的連線在容器內看到的來源也是預設閘道，與本機連線無法區分；不加任何標頭、又把 Host 改寫成 127.0.0.1 的反向代理也一樣。這個閘門是多一層保護，登入與權杖驗證仍然有效。要完全關閉請設定 `ALLSET_MCP_ENABLED=false` |
| 沒有內建 TLS                    | 預設只走 loopback。對外請使用反向代理提供 HTTPS                                                                                                                                                                                                                       |
| 單一程序                        | 連接器、瀏覽器控制與 HTTP 伺服器在同一個程序內，沒有進一步的程序隔離                                                                                                                                                                                                  |
| 上游相依套件的已知弱點尚未修正  | 已判讀在預設部署下不可被未授權者利用（見上）；修正需等上游升級                                                                                                                                                                                                        |
