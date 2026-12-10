# ADR 0002：為 MCP 內建 OAuth 2.1 授權伺服器

- 狀態：已採用
- 日期：2026-12-07
- 相關：[ADR 0001](0001-node-host-with-platform-adapters.md)、[ADR 0003](0003-totp-two-factor-login.md)

## 背景

上游在 Cloudflare 上靠 Access Managed OAuth 讓 AI 助理登入 MCP。地端移植的第一版只提供
Bearer token（在帳號頁手動建立後貼到用戶端），因此只接受 OAuth 的用戶端（多數雲端 AI 服務的
自訂連接器）無法連線。

需求（來自 repository 擁有者）：

- 遵循現行 MCP Authorization 規範：OAuth 2.1、PKCE、token 到期與撤銷、細粒度 scope。
- 預設僅允許唯讀的財務查詢；不得暴露銀行憑證與加密金鑰。
- 不得強制依賴第三方雲端身分驗證服務，全部功能可在地端運作。
- 遠端 MCP 存取預設關閉，由使用者明確啟用。

## 評估的方案

| 方案                                                 | 評估                                                                                                    |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| A. 外接身分提供者（Keycloak、Authentik、雲端 IdP）   | 多一個需要維運的服務，或依賴雲端；與「不強制依賴第三方」衝突。可作為日後的選項，不能是唯一途徑          |
| B. 在前面放 OAuth 反向代理（oauth2-proxy 等）        | 這類代理是「保護網站」用的 OAuth 用戶端，不是 MCP 規範要的授權伺服器（沒有動態註冊、resource metadata） |
| C. 使用現成的 Node.js OAuth 伺服器函式庫             | 可行，但多數函式庫以 OIDC 為中心、體積大，且需要自行接上儲存與同意頁；MCP 需要的只是其中一小部分        |
| **D. 在主機層內建一個只做 MCP 所需功能的授權伺服器** | 沒有新的執行期相依與外部服務；協定面小（6 個端點），可以完整測試                                        |

## 決定

採用 D：在 `onprem/src/auth/oauth.ts` 與 `oauth-store.ts` 內建授權伺服器，與既有的本機帳號共用登入狀態。

### 實作的規範

| 規範                                   | 端點／行為                                                                                                              |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| RFC 9728 Protected Resource Metadata   | `/.well-known/oauth-protected-resource` 與 `…/mcp`；`/mcp` 回 401 時以 `WWW-Authenticate` 的 `resource_metadata` 指向它 |
| RFC 8414 Authorization Server Metadata | `/.well-known/oauth-authorization-server`                                                                               |
| RFC 7591 Dynamic Client Registration   | `POST /onprem/oauth/register`                                                                                           |
| OAuth 2.1 Authorization Code + PKCE    | `/onprem/oauth/authorize`、`POST /onprem/oauth/token`；只接受 `S256`，沒有 implicit 與 password grant                   |
| Refresh token rotation                 | 每次 refresh 換新；舊的再出現即撤銷整個授權                                                                             |
| RFC 7009 Revocation                    | `POST /onprem/oauth/revoke`                                                                                             |
| RFC 8707 Resource Indicators           | token 綁定到 `<origin>/mcp`，不能用來呼叫 `/api`，也不能跨主機名稱使用                                                  |
| RFC 9207                               | 授權回應帶 `iss`                                                                                                        |
| RFC 8252                               | loopback 的 redirect URI 不比對 port                                                                                    |

### 主要的設計選擇

**Scope 與預設唯讀。** scope 沿用既有 API token 的三級：`read`、`sync`、`write`。
授予的 scope ＝「用戶端要求的」∩「使用者在同意頁勾選的」，`read` 一律包含；`sync` 與 `write`
在同意頁預設不勾選。權限的實際執行點不變：仍是上游 `accessMiddleware` 經 `ONPREM_AUTH` 依 HTTP 方法與路徑判斷，
所以 MCP 工具在 Worker 內部轉呼叫 `/api` 時同樣受限。

**權限升級（step-up）。** `/mcp` 回 401 時只提示 `scope="read"`，所以照規範實作的用戶端第一次只會要求唯讀。
當 OAuth token 呼叫的工具因為缺少 scope 被拒絕時，主機層回 `403`，
`WWW-Authenticate: Bearer error="insufficient_scope", scope="<現有的 + 需要的>"`；
支援的用戶端會帶使用者回到同意頁，新增的權限仍然是未勾選、要使用者自己勾。
實作上，拒絕發生在 Worker 內部（MCP 工具轉呼叫 `/api`），上游只會把它包成工具的錯誤文字；
主機層在內部憑證裡帶一個這次請求的識別碼，驗證器拒絕時據此回報，主機層再把整個回應換成 403。
沒有修改上游。手動建立的 API token 沒有授權伺服器可以升級，維持原本的行為（工具回報錯誤）。
代價：OAuth 的 MCP POST 回應要等工具執行完才送出（上游的 MCP 是無狀態的，本來就不串流）。

**憑證不外洩。** 這一點不是靠 OAuth 保證的，而是上游 API 本身不回傳已儲存的憑證；OAuth 只決定「誰可以呼叫哪些端點」。
測試同時驗證兩件事：OAuth token 取不到憑證，而且無法用在 `/api`。

**Token 格式：不透明字串，資料庫只存雜湊。** 沒有使用 JWT：
單一程序本來就要查資料庫確認撤銷狀態，JWT 的「免查詢」沒有好處，卻多了簽章金鑰要管理。
授權碼 60 秒、access token 1 小時、refresh token 30 天。

**用戶端註冊：開放的動態註冊，加上限制。** MCP 用戶端普遍依賴動態註冊，所以註冊端點不需要驗證。
緩解措施：redirect URI 只接受 https、loopback 上的 http 或自訂 scheme；總數上限 100（滿了先清掉沒有有效授權的）；
每 10 分鐘最多 20 次；用戶端名稱在同意頁標示為未經驗證並完整跳脫。
註冊本身不授予任何權限——仍然需要已登入的使用者在同意頁按下允許。

**不支援 Client ID Metadata Documents（CIMD）。** 規範的新版本建議以它取代動態註冊。
它要求伺服器主動抓取用戶端提供的 URL，等於在一個保存銀行憑證的服務上開一個 SSRF 入口；
在主要用戶端仍支援動態註冊的現況下，不值得。日後若有用戶端只支援 CIMD，再以嚴格的目的地限制實作。

**同意頁。** 沿用地端頁面的作法：純 HTML、沒有 JavaScript、嚴格的 CSP。唯一的例外是 `form-action`
要多放行這一次的 redirect URI（Chrome 會把表單送出後的重新導向也納入 `form-action` 檢查）；已在真實瀏覽器確認。
同意必須來自已登入（啟用雙重驗證時也已通過）的 session，並通過同源檢查。

**遠端存取預設關閉。** 新增 `ALLSET_MCP_REMOTE_ENABLED`（預設 `false`）：`/mcp` 與所有 OAuth 端點只回應
loopback 的主機名稱。即使使用者已經為了網頁介面設定反向代理與 `ALLSET_PUBLIC_URL`，MCP 仍然不會對外，
必須另外明確開啟。issuer 與 resource 依請求的主機名稱決定，所以本機與對外可以同時使用，token 互不通用。

增補（2026-12-10）：Host 標頭由用戶端決定，反向代理也常把它改寫成 `127.0.0.1`，不能單獨當作依據。
現在同時要求連線來源是本機（loopback，或在容器內時的預設閘道；可用 `ALLSET_MCP_LOCAL_PEERS` 補充），
而且請求不帶 `Forwarded`、`X-Forwarded-*`、`X-Real-IP`、`Via` 任何一個標頭。
已知的死角：Docker Desktop 上區域網路的連線來源也顯示為閘道；不加標頭的代理無法辨識。
考慮過、沒有採用的作法是讓本機的 MCP 走另一個只發佈在 127.0.0.1 的 port（以監聽位置而不是標頭來區分），
它沒有死角，但會改變本機 MCP 的網址與既有的設定；若日後需要更強的保證再採用。

**保留 API token。** 手動建立的 Bearer token 仍然可用：腳本、不支援 OAuth 的用戶端、以及 `/api` 都需要它。

## 後果

- 只支援 OAuth 的 MCP 用戶端可以連線，不需要任何外部服務。
- 使用者可以在帳號頁看到並撤銷每一個已授權的應用程式。
- 新增的程式碼約 900 行，沒有新的執行期相依。
- 需要持續留意 MCP Authorization 規範的變動（例如 CIMD 成為必要時）。

## 驗證狀態

- `onprem/tests/oauth.test.ts`：18 個測試，以模擬的用戶端走完整個流程與各種拒絕情境。
- `onprem/tests/oauth-sdk-interop.test.ts`：4 個測試，用戶端是官方 MCP TypeScript SDK（`@modelcontextprotocol/client` 2.4.0，
  只作為測試相依）。由 SDK 自己決定打哪些端點與送哪些參數；涵蓋探索、動態註冊、PKCE、自動 refresh、
  權限升級、撤銷後重新授權。上面的「權限升級」就是這個測試發現缺口後補上的。
- 真實瀏覽器（Docker 內的服務）：登入 → 同意頁 → 重新導向到 loopback 的 redirect URI，確認 CSP 沒有擋下。
- **尚未驗證**：與實際的 AI 產品（Claude、ChatGPT、Cursor 等）連線。SDK 互通只涵蓋協定層。各家對規範的實作細節不一，
  這需要使用者以自己的用戶端測試；列在人工驗收清單。
