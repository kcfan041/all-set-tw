// 地端登入、首次設定與帳號管理頁。刻意不依賴前端 bundle：純 HTML 與 inline CSS，
// 沒有任何 JavaScript，搭配嚴格的 CSP。
import type { OAuthGrantInfo } from "./oauth-store";
import type { ApiTokenInfo } from "./store";

export function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STYLE = `
:root { color-scheme: light dark; --bg:#f6f7f9; --card:#fff; --text:#16181d; --muted:#5b6472; --line:#d9dde3; --accent:#0f6fde; --danger:#c0392b; }
@media (prefers-color-scheme: dark) { :root { --bg:#111317; --card:#1a1d23; --text:#eceef2; --muted:#9aa3b2; --line:#2c313a; --accent:#5aa2ff; --danger:#ff7b6b; } }
* { box-sizing: border-box; }
body { margin:0; font-family: system-ui, -apple-system, "Segoe UI", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", sans-serif; background:var(--bg); color:var(--text); line-height:1.6; }
main { max-width: 34rem; margin: 0 auto; padding: 3rem 1.25rem; }
main.wide { max-width: 52rem; }
h1 { font-size:1.5rem; margin:0 0 .25rem; }
h2 { font-size:1.1rem; margin:2rem 0 .75rem; }
p.lead { color:var(--muted); margin:0 0 1.5rem; }
.card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:1.5rem; }
label { display:block; font-weight:600; margin:1rem 0 .35rem; }
input[type=text], input[type=password], select { width:100%; padding:.6rem .7rem; font:inherit; color:inherit; background:transparent; border:1px solid var(--line); border-radius:8px; }
input:focus-visible, select:focus-visible, button:focus-visible, a:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
button { margin-top:1.25rem; padding:.6rem 1.1rem; font:inherit; font-weight:600; color:#fff; background:var(--accent); border:0; border-radius:8px; cursor:pointer; }
button.secondary { color:var(--text); background:transparent; border:1px solid var(--line); }
button.danger { color:var(--danger); background:transparent; border:1px solid var(--line); margin-top:0; padding:.3rem .7rem; }
.hint { color:var(--muted); font-size:.9rem; margin:.35rem 0 0; }
.error { color:var(--danger); border:1px solid var(--danger); border-radius:8px; padding:.6rem .8rem; margin:0 0 1rem; }
.notice { border:1px solid var(--accent); border-radius:8px; padding:.6rem .8rem; margin:0 0 1rem; }
code, .token { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size:.9rem; word-break:break-all; }
.token { display:block; padding:.6rem .8rem; border:1px dashed var(--line); border-radius:8px; margin:.5rem 0; user-select:all; }
table { width:100%; border-collapse:collapse; font-size:.95rem; }
th, td { text-align:left; padding:.5rem .4rem; border-bottom:1px solid var(--line); vertical-align:top; }
.checks label { display:flex; gap:.5rem; align-items:baseline; font-weight:400; margin:.35rem 0; }
.row { display:flex; gap:.75rem; align-items:center; justify-content:space-between; flex-wrap:wrap; }
a { color:var(--accent); }
footer { color:var(--muted); font-size:.85rem; margin-top:1.5rem; }
`;

export function page(
  title: string,
  body: string,
  options: { wide?: boolean } = {},
) {
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} · ALL SET</title>
<style>${STYLE}</style>
</head>
<body>
<main${options.wide ? ' class="wide"' : ""}>
${body}
<footer>ALL SET 地端部署 · 資料與憑證都保存在這台主機</footer>
</main>
</body>
</html>`;
}

export function errorBlock(message?: string) {
  return message
    ? `<p class="error" role="alert">${escapeHtml(message)}</p>`
    : "";
}

export function loginPage(input: {
  next: string;
  error?: string;
  username?: string;
}) {
  return page(
    "登入",
    `<h1>登入 ALL SET</h1>
<p class="lead">請使用這台主機上建立的管理員帳號。</p>
<form class="card" method="post" action="/onprem/login">
${errorBlock(input.error)}
<input type="hidden" name="next" value="${escapeHtml(input.next)}">
<label for="username">帳號</label>
<input id="username" name="username" type="text" autocomplete="username" required autofocus value="${escapeHtml(input.username ?? "")}">
<label for="password">密碼</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">登入</button>
</form>`,
  );
}

export function setupPage(input: {
  error?: string;
  username?: string;
  minimumPasswordLength: number;
}) {
  return page(
    "首次設定",
    `<h1>首次設定</h1>
<p class="lead">建立這台主機的管理員帳號。設定權杖在第一次啟動時寫入容器日誌與 secrets 目錄的 <code>setup-token</code> 檔案。</p>
<form class="card" method="post" action="/onprem/setup">
${errorBlock(input.error)}
<label for="token">設定權杖</label>
<input id="token" name="token" type="password" autocomplete="off" required autofocus>
<p class="hint">執行 <code>docker compose logs allset</code> 可以看到這組權杖。</p>
<label for="username">管理員帳號</label>
<input id="username" name="username" type="text" autocomplete="username" required pattern="[A-Za-z0-9._@\\-]{3,64}" value="${escapeHtml(input.username ?? "")}">
<p class="hint">3 到 64 個字元：英數字與 . _ @ -</p>
<label for="password">密碼</label>
<input id="password" name="password" type="password" autocomplete="new-password" required minlength="${input.minimumPasswordLength}">
<p class="hint">至少 ${input.minimumPasswordLength} 個字元。建議使用密碼管理器產生。</p>
<label for="confirm">再次輸入密碼</label>
<input id="confirm" name="confirm" type="password" autocomplete="new-password" required minlength="${input.minimumPasswordLength}">
<button type="submit">建立帳號</button>
</form>`,
  );
}

export function formatTime(value: number | null) {
  return value === null
    ? "—"
    : new Date(value).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

const SCOPE_LABELS: Record<string, string> = {
  read: "讀取",
  write: "寫入",
  sync: "同步",
};

export function accountPage(input: {
  username: string;
  tokens: ApiTokenInfo[];
  grants?: OAuthGrantInfo[];
  twoFactorEnabled?: boolean;
  mcpUrl: string;
  mcpEnabled: boolean;
  error?: string;
  notice?: string;
  newToken?: string;
}) {
  const grantRows = (input.grants ?? [])
    .map(
      (grant) => `<tr>
<td>${escapeHtml(grant.clientName)}</td>
<td>${grant.scopes.map((scope) => SCOPE_LABELS[scope] ?? scope).join("、")}</td>
<td>${formatTime(grant.createdAt)}</td>
<td>${formatTime(grant.lastUsedAt)}</td>
<td><form method="post" action="/onprem/account/grants/revoke"><input type="hidden" name="id" value="${escapeHtml(grant.id)}"><button class="danger" type="submit">撤銷</button></form></td>
</tr>`,
    )
    .join("\n");
  const active = input.tokens.filter((token) => token.revokedAt === null);
  const rows = active
    .map(
      (token) => `<tr>
<td>${escapeHtml(token.name)}<br><code>${escapeHtml(token.prefix)}…</code></td>
<td>${token.scopes.map((scope) => SCOPE_LABELS[scope] ?? scope).join("、")}</td>
<td>${formatTime(token.lastUsedAt)}</td>
<td>${formatTime(token.expiresAt)}</td>
<td><form method="post" action="/onprem/account/tokens/revoke"><input type="hidden" name="id" value="${escapeHtml(token.id)}"><button class="danger" type="submit">撤銷</button></form></td>
</tr>`,
    )
    .join("\n");

  return page(
    "帳號與存取權杖",
    `<div class="row"><div><h1>帳號與存取權杖</h1><p class="lead">已登入：${escapeHtml(input.username)}</p></div>
<div class="row"><a href="/">回到 ALL SET</a>
<form method="post" action="/onprem/logout"><button class="secondary" type="submit" style="margin-top:0">登出</button></form></div></div>
${errorBlock(input.error)}
${input.notice ? `<p class="notice" role="status">${escapeHtml(input.notice)}</p>` : ""}
${
  input.newToken
    ? `<div class="card"><strong>新的存取權杖</strong>
<p class="hint">這組權杖只會顯示這一次，請立刻存到密碼管理器或 AI 用戶端設定中。</p>
<code class="token">${escapeHtml(input.newToken)}</code></div>`
    : ""
}

<h2>API／MCP 存取權杖</h2>
<div class="card">
<p class="hint">AI 助理與腳本以 <code>Authorization: Bearer &lt;權杖&gt;</code> 連線${
      input.mcpEnabled
        ? `；MCP 端點為 <code>${escapeHtml(input.mcpUrl)}</code>`
        : "。MCP 端點目前已停用（ALLSET_MCP_ENABLED=false）"
    }。權杖無法讀取銀行帳密與加密金鑰。</p>
${
  active.length > 0
    ? `<table><thead><tr><th>名稱</th><th>權限</th><th>上次使用</th><th>到期</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
    : `<p class="hint">尚未建立任何權杖。</p>`
}
<form method="post" action="/onprem/account/tokens">
<label for="name">新權杖名稱</label>
<input id="name" name="name" type="text" required maxlength="100" placeholder="例如：Claude Desktop">
<fieldset class="checks" style="border:0;padding:0;margin:1rem 0 0">
<legend style="font-weight:600;padding:0">權限</legend>
<label><input type="checkbox" checked disabled> 讀取：查詢餘額、交易、發票與同步狀態（一律包含）</label>
<label><input type="checkbox" name="scope" value="sync"> 同步：觸發資料來源同步（會登入銀行）</label>
<label><input type="checkbox" name="scope" value="write"> 寫入：修改分類、規則、手動記錄與資料來源設定</label>
</fieldset>
<label for="expires">有效期限</label>
<select id="expires" name="expires">
<option value="90">90 天</option>
<option value="30">30 天</option>
<option value="365">1 年</option>
<option value="0">不過期（僅限唯讀權杖）</option>
</select>
<label for="token-password">目前的密碼</label>
<input id="token-password" name="current_password" type="password" autocomplete="current-password" required>
${
  input.twoFactorEnabled
    ? `<label for="token-code">驗證碼（或備援碼）</label>
<input id="token-code" name="code" type="text" autocomplete="one-time-code" required maxlength="20">`
    : ""
}
<p class="hint">權杖是不經過登入流程的長期憑證，建立前需要再確認一次身分。</p>
<button type="submit">建立權杖</button>
</form>
</div>

<h2>已授權的應用程式（OAuth）</h2>
<div class="card">
<p class="hint">支援 OAuth 的 AI 助理會在連線時開啟授權頁，由你決定要給它哪些權限。撤銷後它的存取權立即失效。</p>
${
  grantRows
    ? `<table><thead><tr><th>應用程式</th><th>權限</th><th>授權時間</th><th>上次使用</th><th></th></tr></thead><tbody>${grantRows}</tbody></table>`
    : `<p class="hint">目前沒有已授權的應用程式。</p>`
}
</div>

<h2>雙重驗證</h2>
<div class="card">
<p>${input.twoFactorEnabled ? "已啟用：登入時除了密碼，還需要驗證器 App 的驗證碼。" : "尚未啟用。啟用後，登入時除了密碼還需要驗證器 App 產生的驗證碼。"}</p>
<p><a href="/onprem/account/2fa">${input.twoFactorEnabled ? "管理雙重驗證" : "設定雙重驗證"}</a></p>
</div>

<h2>變更密碼</h2>
<form class="card" method="post" action="/onprem/account/password">
<label for="current">目前的密碼</label>
<input id="current" name="current" type="password" autocomplete="current-password" required>
<label for="password">新密碼</label>
<input id="password" name="password" type="password" autocomplete="new-password" required>
<label for="confirm">再次輸入新密碼</label>
<input id="confirm" name="confirm" type="password" autocomplete="new-password" required>
<label><input type="checkbox" name="keep_credentials"> 保留既有的存取權杖與已授權的應用程式</label>
<p class="hint">變更後所有瀏覽器都會被登出，既有的存取權杖與 OAuth 授權也會一併撤銷（它們可能是在密碼外洩期間建立的）。只有在確定它們都是你自己建立的時候才勾選保留。</p>
<button type="submit">變更密碼</button>
</form>`,
    { wide: true },
  );
}

export function messagePage(title: string, message: string) {
  return page(
    title,
    `<h1>${escapeHtml(title)}</h1><div class="card"><p>${escapeHtml(message)}</p><p><a href="/">回到首頁</a></p></div>`,
  );
}
