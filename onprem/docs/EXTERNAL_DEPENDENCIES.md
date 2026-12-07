# 外部網路依賴清單

地端部署不等於離線：ALL SET 的工作就是到金融機構抓資料。這份清單列出服務執行時會連到的所有外部目的地，
依必要性分成四類。主機清單取自上游 v1.9.1 的原始碼（`apps/worker/src`、`apps/web/src`）。

**地端 Runtime 本身（`onprem/`）不會主動連到任何外部服務**：沒有遙測、沒有更新檢查、沒有授權驗證。
它發出的外部連線只有使用者設定的 AI API（選用）。

## 1. 本機服務（不離開主機）

| 元件                                      | 說明                                                        |
| ----------------------------------------- | ----------------------------------------------------------- |
| SQLite（`app.sqlite`、`platform.sqlite`） | 檔案，在 `allset-data` volume                               |
| Queue、排程器、Durable Object             | 同一個程序內                                                |
| Chromium                                  | 同一個容器內的子程序；與伺服器之間以 loopback 上的 CDP 溝通 |
| Ollama（選用）                            | 另一個容器，經 Docker 內部網路                              |

## 2. 必要的外部金融資料來源

只有在使用者**設定了該資料來源**之後才會連線。傳送的資料是登入該機構所需的憑證與查詢請求，
與使用者親自登入該機構網站或 App 時相同。

| 資料來源          | 目的地                                                                                                 | 連線方式                   |
| ----------------- | ------------------------------------------------------------------------------------------------------ | -------------------------- |
| 電子發票          | `invoiceapp.nat.gov.tw`、`uia.einvoice.nat.gov.tw`、`upi.einvoice.nat.gov.tw`                          | `fetch`                    |
| 集保 e 存摺       | `epassbooksys.tdcc.com.tw`、`digitalprocesssys-epassbook.cdn.hinet.net`                                | `fetch`                    |
| 玉山銀行          | `ebank.esunbank.com.tw`、`iesc.esunbank.com`                                                           | 瀏覽器                     |
| 國泰世華銀行      | `www.cathaybk.com.tw`                                                                                  | 瀏覽器                     |
| 永豐行動銀行      | `m.sinopac.com`                                                                                        | 瀏覽器                     |
| 台新銀行          | `my.taishinbank.com.tw`                                                                                | 瀏覽器                     |
| 中國信託銀行      | `eb.ctbcbank.com`                                                                                      | `fetch`                    |
| 王道銀行          | `www.o-bank.com`                                                                                       | `fetch`                    |
| 華南銀行          | `netbank.hncb.com.tw`                                                                                  | 瀏覽器                     |
| 新光銀行          | `mbanking.skbank.com.tw`                                                                               | `fetch`                    |
| 第一銀行          | `ibank.firstbank.com.tw`                                                                               | 瀏覽器                     |
| 凱基銀行          | `ib.kgibank.com.tw`                                                                                    | 瀏覽器                     |
| 兆豐銀行          | `mobile.megabank.com.tw`                                                                               | `fetch`                    |
| 將來銀行          | `api.nextbank.com.tw`                                                                                  | `fetch`                    |
| 樂天國際銀行      | `www.rakuten-bank.com.tw`                                                                              | 瀏覽器                     |
| 台北富邦銀行      | `ebank.taipeifubon.com.tw`                                                                             | 瀏覽器（請求經伺服器代發） |
| 遠東商銀          | `ebank.feib.com.tw`                                                                                    | 瀏覽器                     |
| 聯邦 New New Bank | `newnewbank.ubot.com.tw`                                                                               | `fetch`                    |
| 彰化銀行          | `www.chb.com.tw`                                                                                       | 瀏覽器                     |
| 永豐金證券        | `www.sinotrade.com.tw`、`service.sinotrade.com.tw`、`ca.sinotrade.com.tw`、`aiinvest.sinotrade.com.tw` | 瀏覽器                     |
| Binance           | `api.binance.com`、`fapi.binance.com`、`dapi.binance.com`                                              | 瀏覽器內的 `fetch`         |
| MAX 交易所        | `max-api.maicoin.com`                                                                                  | 瀏覽器內的 `fetch`         |

以瀏覽器連線的來源，頁面本身還會載入該機構網站引用的第三方資源（CDN、分析、驗證碼服務）。
上游在部分連接器中會攔截並阻擋已知的追蹤與廣告網域（原始碼中出現的
`analytics.google.com`、`ad.doubleclick.net`、`cathayunitedbank.tt.omtrdc.net`、
`faro-collector-prod-ap-southeast-1.grafana.net`、`www.google.com` 即屬於這類清單或頁面相依），
這部分行為沒有修改。其餘第三方資源的清單取決於各銀行網站，不在本專案控制範圍內，也沒有逐一盤點。

## 3. 其他功能性連線

| 目的地                                      | 用途                       | 觸發條件                                           | 傳送的資料                     | 可否停用                             |
| ------------------------------------------- | -------------------------- | -------------------------------------------------- | ------------------------------ | ------------------------------------ |
| `open.er-api.com`                           | 匯率（外幣資產換算新台幣） | 有外幣資產或手動更新匯率時                         | 無個人資料；只有基準幣別的查詢 | 沒有外幣資產時不影響功能；無獨立開關 |
| `max-api.maicoin.com`（公開行情）           | 加密貨幣價格換算           | 有加密貨幣持倉時                                   | 無個人資料                     | 沒有加密貨幣資產時不連線；無獨立開關 |
| 瀏覽器廠商的推播服務（FCM、Mozilla、Apple） | Web Push 通知              | 使用者在瀏覽器**訂閱通知**後，同步完成或繳款提醒時 | 加密後的通知內容（標題與摘要） | 不訂閱通知即不連線                   |

## 4. 使用者選擇啟用的服務

| 目的地                            | 用途                                     | 預設                                      | 傳送的資料                                           |
| --------------------------------- | ---------------------------------------- | ----------------------------------------- | ---------------------------------------------------- |
| `AI_BASE_URL` 指定的主機          | 驗證碼辨識                               | 關閉                                      | 驗證碼圖片                                           |
| 同上                              | 交易分類                                 | 關閉，另需 `AI_ALLOW_FINANCIAL_DATA=true` | 交易日期、金額、幣別、摘要、交易對象、發票賣方與品項 |
| `api.cloudflare.com`              | `AI_PROVIDER=cloudflare` 時的 Workers AI | 關閉                                      | 同上兩項                                             |
| `ALLSET_BROWSER_PROXY` 指定的代理 | 瀏覽器的對外連線                         | 關閉                                      | 所有經瀏覽器的銀行流量                               |

## 5. 來自使用者瀏覽器的連線（不是伺服器發出的）

前端在使用者的瀏覽器中執行，下列請求由**使用者的瀏覽器**直接發出：

| 目的地                                                          | 用途                                   | 傳送的資料                                     |
| --------------------------------------------------------------- | -------------------------------------- | ---------------------------------------------- |
| `raw.githubusercontent.com`                                     | 「更新紀錄」讀取上游的 `releases.json` | 無（公開檔案的 GET；GitHub 會看到使用者的 IP） |
| `github.com`、`www.exchangerate-api.com`、`dash.cloudflare.com` | 頁面上的說明連結                       | 只有在使用者點擊時                             |

「更新紀錄」的請求是上游前端的行為，地端沒有修改前端，所以無法關閉。它不包含任何金融或帳號資料。

## 6. 非必要的遙測

| 項目                                                                                       | 狀態                                                                   |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| 地端 Runtime 的遙測或回報                                                                  | 沒有                                                                   |
| 上游應用程式的遙測                                                                         | 原始碼中沒有發現                                                       |
| Chromium 的背景連線（元件更新、時間校正、帳號服務、安全瀏覽更新、metrics、當機回報、同步） | 以啟動參數關閉，並讓相關主機在瀏覽器內無法解析；已用封包擷取驗證，見下 |
| Cloudflare Observability（`wrangler.app.toml`）                                            | 只在 Cloudflare 部署生效，地端不適用                                   |

### 以封包擷取驗證（2026-12-07）

在容器的網路命名空間內以 `tcpdump` 擷取所有非 loopback 的封包：

| 情境                                                                      | 結果                                                                                                                                          |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 第一次擷取：只靠上表的啟動參數，開著一個閒置的 Chromium 約 3 分鐘         | **有對外連線**：`clients2.google.com`（時間校正）、`accounts.google.com`、`update.googleapis.com`、`edgedl.me.gvt1.com`（下載了一個元件更新） |
| 修正後再次擷取：伺服器閒置、排程每分鐘觸發、另開一個 Chromium 維持 3 分鐘 | **0 個對外封包**（含 DNS）。擷取本身以對照查詢確認有在運作                                                                                    |

也就是說，光靠 Chromium 的參數並不夠。修正的方式是再加上幾個參數，並以 `--host-resolver-rules`
讓 Chromium 自己的背景服務主機無法解析（清單在 `onprem/src/browser/binding.ts` 的 `BACKGROUND_SERVICE_HOSTS`）。
清單刻意不包含 `www.google.com` 與 `gstatic.com`，因為銀行頁面的 reCAPTCHA 需要它們。

這項驗證的範圍：

- Node.js 伺服器在沒有設定任何資料來源時，閒置與排程觸發期間都不對外連線。
- Chromium 在只開空白頁時不對外連線。
- **沒有涵蓋**：載入真實銀行頁面時 Chromium 的行為、Chromium 改版後新增的背景服務。
  要自行重測，可以用 `allset browser-check --hold 180` 讓瀏覽器維持開啟，同時在主機上擷取封包。

## 建置時的連線

| 目的地                                  | 用途                             |
| --------------------------------------- | -------------------------------- |
| `registry.npmjs.org`                    | npm 套件（版本由 lockfile 固定） |
| `registry-1.docker.io` 等               | 基底映像檔（以 digest 固定）     |
| `deb.debian.org`、`security.debian.org` | Chromium、字型、tini             |

執行中的容器不需要這些連線。

## 想進一步限制對外連線

可以在主機防火牆或 Docker 網路層只放行第 2 類中你實際使用的機構，加上 `open.er-api.com`。
以瀏覽器連線的銀行會載入額外的第三方網域，過度限制可能讓登入頁無法運作，需要逐一測試。
