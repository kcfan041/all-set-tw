// 雙重驗證的頁面：登入第二步驟，以及帳號頁內的設定、備援碼與停用。
import qrcode from "qrcode-generator";
import { errorBlock, escapeHtml, page } from "./pages";

/** 以內嵌 SVG 產生 QR code；不載入外部資源，也不需要 JavaScript。 */
export function qrSvg(text: string) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  const margin = 4;
  const cells: string[] = [];
  for (let row = 0; row < size; row += 1)
    for (let column = 0; column < size; column += 1)
      if (qr.isDark(row, column))
        cells.push(`M${column + margin},${row + margin}h1v1h-1z`);
  const total = size + margin * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="220" height="220" role="img" aria-label="驗證器設定用的 QR code" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#fff"/><path d="${cells.join("")}" fill="#000"/></svg>`;
}

export function twoFactorLoginPage(input: { error?: string }) {
  return page(
    "雙重驗證",
    `<h1>雙重驗證</h1>
<p class="lead">密碼正確。請輸入驗證器 App 顯示的 6 位數驗證碼。</p>
<form class="card" method="post" action="/onprem/login/2fa">
${errorBlock(input.error)}
<label for="code">驗證碼或備援碼</label>
<input id="code" name="code" type="text" inputmode="text" autocomplete="one-time-code" required autofocus maxlength="20">
<p class="hint">拿不到驗證器時，可以輸入一組尚未用過的備援碼（格式 XXXXX-XXXXX）。</p>
<button type="submit">驗證</button>
</form>
<p><a href="/onprem/logout">取消，改用其他帳號登入</a></p>`,
  );
}

function backupCodesBlock(codes: string[]) {
  return `<div class="card"><strong>備援碼</strong>
<p class="hint">每組只能使用一次，而且只會顯示這一次。請存到密碼管理器或印出來收好；拿不到驗證器時用它登入。</p>
<code class="token">${codes.map(escapeHtml).join("<br>")}</code></div>`;
}

export function twoFactorSettingsPage(input: {
  username: string;
  enabled: boolean;
  /** 尚未確認的密鑰（base32）與對應的 otpauth URI。 */
  pending?: { secret: string; uri: string };
  remainingBackupCodes: number;
  newBackupCodes?: string[];
  error?: string;
  notice?: string;
}) {
  const header = `<div class="row"><div><h1>雙重驗證</h1><p class="lead">已登入：${escapeHtml(input.username)}</p></div>
<a href="/onprem/account">回到帳號頁</a></div>
${errorBlock(input.error)}
${input.notice ? `<p class="notice" role="status">${escapeHtml(input.notice)}</p>` : ""}
${input.newBackupCodes ? backupCodesBlock(input.newBackupCodes) : ""}`;

  if (input.enabled) {
    return page(
      "雙重驗證",
      `${header}
<div class="card">
<p><strong>已啟用。</strong>登入時除了密碼，還需要驗證器 App 的驗證碼。</p>
<p class="hint">尚未使用的備援碼：${input.remainingBackupCodes} 組。</p>
</div>

<h2>重新產生備援碼</h2>
<form class="card" method="post" action="/onprem/account/2fa/backup-codes">
<p class="hint">舊的備援碼會全部失效。</p>
<label for="regen-password">目前的密碼</label>
<input id="regen-password" name="password" type="password" autocomplete="current-password" required>
<label for="regen-code">驗證碼</label>
<input id="regen-code" name="code" type="text" autocomplete="one-time-code" required maxlength="20">
<button type="submit">產生新的備援碼</button>
</form>

<h2>停用雙重驗證</h2>
<form class="card" method="post" action="/onprem/account/2fa/disable">
<p class="hint">停用後只需要密碼就能登入。之後可以隨時重新啟用。</p>
<label for="disable-password">目前的密碼</label>
<input id="disable-password" name="password" type="password" autocomplete="current-password" required>
<label for="disable-code">驗證碼或備援碼</label>
<input id="disable-code" name="code" type="text" autocomplete="one-time-code" required maxlength="20">
<button class="secondary" type="submit">停用</button>
</form>`,
      { wide: true },
    );
  }

  if (input.pending) {
    const grouped = input.pending.secret.replace(/(.{4})/g, "$1 ").trim();
    return page(
      "設定雙重驗證",
      `${header}
<div class="card">
<p><strong>步驟 1：</strong>以驗證器 App（Google Authenticator、1Password、Aegis、Microsoft Authenticator 等）掃描這個 QR code。</p>
<p>${qrSvg(input.pending.uri)}</p>
<p class="hint">無法掃描時，在 App 中選擇手動輸入，類型為「以時間為準」（TOTP），金鑰如下：</p>
<code class="token">${escapeHtml(grouped)}</code>
<p class="hint">這把金鑰等同於你的第二把鑰匙，不要傳給別人。</p>
</div>
<form class="card" method="post" action="/onprem/account/2fa/confirm">
<p><strong>步驟 2：</strong>輸入 App 顯示的 6 位數驗證碼，確認設定正確。</p>
<label for="code">驗證碼</label>
<input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required autofocus maxlength="6">
<label><input type="checkbox" name="keep_credentials"> 保留既有的存取權杖與已授權的應用程式</label>
<p class="hint">啟用後，其他瀏覽器會被登出。既有的存取權杖與 OAuth 授權不經過第二步驟，預設會一併撤銷；需要的話之後再重新建立。</p>
<button type="submit">啟用雙重驗證</button>
</form>
<form method="post" action="/onprem/account/2fa/cancel"><button class="secondary" type="submit">取消設定</button></form>`,
      { wide: true },
    );
  }

  return page(
    "雙重驗證",
    `${header}
<div class="card">
<p><strong>尚未啟用。</strong>啟用後，即使密碼外洩，沒有你手機上的驗證器也無法登入。</p>
<p class="hint">驗證碼完全在這台主機與你的手機上計算，不需要網路，也不經過任何第三方服務。</p>
<form method="post" action="/onprem/account/2fa/begin">
<label for="password">目前的密碼</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">開始設定</button>
</form>
</div>`,
    { wide: true },
  );
}
