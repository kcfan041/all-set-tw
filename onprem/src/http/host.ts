// 主機層的請求管線：取代 Cloudflare Access 在 Worker 前面做的事。
//
//   Host 檢查 → /onprem/* 登入與帳號頁 → 身分驗證（session cookie 或 Bearer token）
//   → CSRF 檢查 → 附上內部憑證 → 交給上游 Worker 的 app.fetch → 補上安全標頭
//
// 預設拒絕：沒有通過驗證的請求不會到達上游程式碼，靜態資源也一樣
// （少數不含資料的 PWA 圖示與 manifest 例外，瀏覽器抓取它們時不帶 Cookie）。
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  ASSERTION_HEADER,
  isRequestAllowed,
  type AssertionAuthority,
  type Identity,
} from "../auth/assertion";
import { createOAuthRoutes, MCP_RESOURCE_PATH } from "../auth/oauth";
import { ACCESS_TOKEN_PREFIX, type OAuthStore } from "../auth/oauth-store";
import { accountPage, loginPage, messagePage, setupPage } from "../auth/pages";
import {
  twoFactorLoginPage,
  twoFactorSettingsPage,
} from "../auth/pages-two-factor";
import {
  otpauthUri,
  PENDING_LOGIN_TTL_SECONDS,
  PendingLoginAuthority,
  type TwoFactorStore,
} from "../auth/two-factor";
import {
  PASSWORD_MIN_LENGTH,
  TOKEN_SCOPES,
  USERNAME_PATTERN,
  validatePassword,
  type AuthStore,
  type TokenScope,
  type User,
} from "../auth/store";

export type HostDependencies = {
  auth: AuthStore;
  authority: AssertionAuthority;
  /** 上游 Worker：app.fetch(request, env, ctx)。 */
  forward: (request: Request) => Promise<Response>;
  /** 首次設定權杖是否正確；設定完成後一律回 false。 */
  verifySetupToken: (token: string) => boolean;
  onSetupComplete: () => void;
  health: () => { ok: boolean; detail?: Record<string, unknown> };
  allowedHosts: Set<string>;
  trustProxy: boolean;
  publicUrl?: URL;
  sessionTtlMs: number;
  mcpEnabled: boolean;
  /** MCP 的 OAuth 授權伺服器；未提供時只接受 API token。 */
  oauth?: OAuthStore;
  /** 是否允許從 loopback 以外的主機名稱使用 MCP 與 OAuth。預設關閉。 */
  mcpRemoteEnabled: boolean;
  /**
   * loopback 以外、仍視為「本機」的連線來源。在容器內，從主機 127.0.0.1 連到已發佈的 port
   * 時，來源位址是容器的預設閘道，不是 loopback。
   */
  mcpLocalPeers?: ReadonlySet<string>;
  /** 登入雙重驗證（TOTP 與備援碼）。 */
  twoFactor?: TwoFactorStore;
  log?: (event: Record<string, unknown>) => void;
};

export type RequestInfo = { remoteAddress?: string };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const FORM_BODY_LIMIT = 64 * 1024;
const SESSION_COOKIE = "allset_session";
const SECURE_SESSION_COOKIE = "__Host-allset_session";

// 瀏覽器抓取這些檔案時不帶 Cookie（manifest、圖示）；內容不含任何使用者資料。
const PUBLIC_ASSETS = new Set([
  "/site.webmanifest",
  "/favicon.ico",
  "/favicon-16x16.png",
  "/favicon-32x32.png",
  "/apple-touch-icon.png",
  "/icon-192x192.png",
  "/icon-512x512.png",
]);

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function html(body: string, status = 200, headers?: Record<string, string>) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": PAGE_CSP,
      ...headers,
    },
  });
}

function redirect(location: string, headers?: Record<string, string>) {
  return new Response(null, {
    status: 303,
    headers: { Location: location, "Cache-Control": "no-store", ...headers },
  });
}

function apiError(status: number, code: string, message: string) {
  return new Response(
    JSON.stringify({ success: false, error: { code, message } }),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
}

function parseCookies(header: string | null) {
  const cookies = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return cookies;
}

/** 只接受站內相對路徑，避免登入後被導向外部網站。 */
const NEXT_BASE = "http://next.invalid";

/**
 * 登入後要回到的位置：只接受這個站台內的路徑。
 * 瀏覽器會忽略 URL 裡的 Tab 與換行、並把反斜線當成斜線，所以 `/\t/evil.example`
 * 會被解讀成 `//evil.example`；因此含控制字元或反斜線的一律拒絕，
 * 其餘的實際解析一次，確認沒有離開原本的來源，再用解析後的結果。
 */
export function safeNextPath(value: string | null | undefined) {
  if (!value || !value.startsWith("/")) return "/";
  // oxlint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return "/";
  let parsed: URL;
  try {
    parsed = new URL(value, NEXT_BASE);
  } catch {
    return "/";
  }
  if (parsed.origin !== NEXT_BASE) return "/";
  const next = parsed.pathname + parsed.search + parsed.hash;
  if (!next.startsWith("/") || next.startsWith("//")) return "/";
  if (next.startsWith("/onprem/login") || next.startsWith("/onprem/setup"))
    return "/";
  return next;
}

/** 經過代理伺服器的請求會帶的標頭；有任何一個就不是直接來自本機的連線。 */
const PROXY_HEADERS = [
  "Forwarded",
  "X-Forwarded-For",
  "X-Forwarded-Host",
  "X-Forwarded-Proto",
  "X-Real-IP",
  "Via",
];

function normalizeAddress(address: string | undefined) {
  if (!address) return undefined;
  const lower = address.toLowerCase();
  return lower.startsWith("::ffff:") ? lower.slice(7) : lower;
}

function isLoopbackAddress(address: string) {
  return address === "::1" || /^127\.\d+\.\d+\.\d+$/.test(address);
}

function safeEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createHostHandler(deps: HostDependencies) {
  function isSecure(request: Request) {
    if (deps.trustProxy) {
      const forwarded = request.headers
        .get("X-Forwarded-Proto")
        ?.split(",")[0]
        ?.trim()
        .toLowerCase();
      if (forwarded) return forwarded === "https";
    }
    if (deps.publicUrl) return deps.publicUrl.protocol === "https:";
    return new URL(request.url).protocol === "https:";
  }

  function clientAddress(request: Request, info: RequestInfo) {
    if (deps.trustProxy) {
      const forwarded = request.headers
        .get("X-Forwarded-For")
        ?.split(",")[0]
        ?.trim();
      if (forwarded) return forwarded;
    }
    return info.remoteAddress ?? "unknown";
  }

  function cookieName(request: Request) {
    return isSecure(request) ? SECURE_SESSION_COOKIE : SESSION_COOKIE;
  }

  function sessionCookie(request: Request, token: string, maxAgeMs: number) {
    return [
      `${cookieName(request)}=${token}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
      ...(isSecure(request) ? ["Secure"] : []),
    ].join("; ");
  }

  function sessionToken(request: Request) {
    return parseCookies(request.headers.get("Cookie")).get(cookieName(request));
  }

  function sessionUser(request: Request): User | undefined {
    const token = sessionToken(request);
    return token ? deps.auth.findSession(token) : undefined;
  }

  /**
   * 以 Cookie 驗證的寫入請求必須來自同一個網站。瀏覽器的跨站請求一定帶 Origin
   *（或至少 Referer）；兩者都沒有的請求不放行。
   */
  function isSameOrigin(request: Request) {
    const host = request.headers.get("Host")?.toLowerCase();
    if (!host) return false;
    const origin = request.headers.get("Origin");
    const source = origin ?? request.headers.get("Referer");
    if (!source || source === "null") return false;
    try {
      return new URL(source).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }

  async function readForm(request: Request) {
    const length = Number(request.headers.get("Content-Length") ?? "0");
    if (!Number.isFinite(length) || length > FORM_BODY_LIMIT) return undefined;
    const type = request.headers.get("Content-Type") ?? "";
    if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded"))
      return undefined;
    const text = await request.text();
    if (text.length > FORM_BODY_LIMIT) return undefined;
    return new URLSearchParams(text);
  }

  /** 用戶端實際使用的 origin：OAuth 的 issuer 與 MCP 的 resource 都由它決定。 */
  function externalOrigin(request: Request) {
    const url = new URL(request.url);
    const host = request.headers.get("Host") ?? url.host;
    const scheme = LOOPBACK_HOSTNAMES.has(url.hostname)
      ? url.protocol
      : isSecure(request)
        ? "https:"
        : "http:";
    return `${scheme}//${host}`;
  }

  const oauth = deps.oauth
    ? createOAuthRoutes({
        store: deps.oauth,
        html,
        redirect,
        readForm,
        isSameOrigin,
        sessionUser,
        externalOrigin,
        log: deps.log,
      })
    : undefined;

  // 密碼已通過、等待第二步驟的狀態放在短效的簽章 Cookie，不建立 session。
  const pendingLogins = new PendingLoginAuthority();

  function pendingCookieName(request: Request) {
    return isSecure(request) ? "__Host-allset_2fa" : "allset_2fa";
  }

  function pendingCookie(
    request: Request,
    token: string,
    maxAgeSeconds: number,
  ) {
    return [
      `${pendingCookieName(request)}=${token}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSeconds}`,
      ...(isSecure(request) ? ["Secure"] : []),
    ].join("; ");
  }

  // ---- /onprem/* -----------------------------------------------------------

  async function handleSetup(request: Request) {
    if (deps.auth.hasUsers()) return redirect("/onprem/login");
    if (request.method === "GET")
      return html(setupPage({ minimumPasswordLength: PASSWORD_MIN_LENGTH }));
    if (request.method !== "POST") return apiError(405, "INVALID_REQUEST", "");
    if (!isSameOrigin(request))
      return html(messagePage("無法完成設定", "請求來源不正確。"), 403);
    const form = await readForm(request);
    if (!form)
      return html(messagePage("無法完成設定", "表單格式不正確。"), 400);

    const username = (form.get("username") ?? "").trim();
    const password = form.get("password") ?? "";
    const fail = (error: string, status = 400) =>
      html(
        setupPage({
          error,
          username,
          minimumPasswordLength: PASSWORD_MIN_LENGTH,
        }),
        status,
      );

    const lockKey = "setup";
    const locked = deps.auth.lockedForSeconds(lockKey);
    if (locked > 0)
      return fail(
        `嘗試次數過多，請在 ${Math.ceil(locked / 60)} 分鐘後再試。`,
        429,
      );
    if (!deps.verifySetupToken((form.get("token") ?? "").trim())) {
      deps.auth.recordLoginFailure(lockKey);
      return fail("設定權杖不正確。", 403);
    }
    if (!USERNAME_PATTERN.test(username))
      return fail("帳號格式不正確：3 到 64 個字元，可使用英數字與 . _ @ -");
    const passwordError = validatePassword(password);
    if (passwordError) return fail(passwordError);
    if (password !== (form.get("confirm") ?? ""))
      return fail("兩次輸入的密碼不一致。");
    // 兩個請求同時通過權杖檢查時，只有第一個可以建立帳號。
    if (deps.auth.hasUsers()) return redirect("/onprem/login");

    const user = deps.auth.createUser(username, password);
    deps.auth.clearLoginFailures(lockKey);
    deps.onSetupComplete();
    deps.log?.({ event: "onprem_setup_completed" });
    const token = deps.auth.createSession(
      user.id,
      deps.sessionTtlMs,
      request.headers.get("User-Agent") ?? undefined,
    );
    return redirect("/", {
      "Set-Cookie": sessionCookie(request, token, deps.sessionTtlMs),
    });
  }

  async function handleLogin(request: Request, info: RequestInfo) {
    const url = new URL(request.url);
    if (!deps.auth.hasUsers()) return redirect("/onprem/setup");
    if (request.method === "GET") {
      const next = safeNextPath(url.searchParams.get("next"));
      if (sessionUser(request)) return redirect(next);
      return html(loginPage({ next }));
    }
    if (request.method !== "POST") return apiError(405, "INVALID_REQUEST", "");
    if (!isSameOrigin(request))
      return html(messagePage("無法登入", "請求來源不正確。"), 403);
    const form = await readForm(request);
    if (!form) return html(messagePage("無法登入", "表單格式不正確。"), 400);

    const username = (form.get("username") ?? "").trim();
    const next = safeNextPath(form.get("next"));
    const fail = (error: string, status: number) =>
      html(loginPage({ next, error, username }), status);

    // 同時以帳號與來源位址計數：擋住對單一帳號的暴力嘗試，也擋住同一來源掃多個帳號。
    const subjects = [
      `user:${username.toLowerCase()}`,
      `addr:${clientAddress(request, info)}`,
    ];
    const locked = Math.max(
      ...subjects.map((subject) => deps.auth.lockedForSeconds(subject)),
    );
    if (locked > 0)
      return fail(
        `登入失敗次數過多，請在 ${Math.ceil(locked / 60)} 分鐘後再試。`,
        429,
      );

    const user = deps.auth.checkPassword(username, form.get("password") ?? "");
    if (!user) {
      for (const subject of subjects) deps.auth.recordLoginFailure(subject);
      deps.log?.({ event: "onprem_login_failed" });
      return fail("帳號或密碼不正確。", 401);
    }
    if (deps.twoFactor?.isEnabled(user.id)) {
      // 還沒完成登入：不建立 session，也先不清除失敗計數。
      return redirect("/onprem/login/2fa", {
        "Set-Cookie": pendingCookie(
          request,
          pendingLogins.issue({ userId: user.id, next }),
          PENDING_LOGIN_TTL_SECONDS,
        ),
      });
    }
    for (const subject of subjects) deps.auth.clearLoginFailures(subject);
    const token = deps.auth.createSession(
      user.id,
      deps.sessionTtlMs,
      request.headers.get("User-Agent") ?? undefined,
    );
    return redirect(next, {
      "Set-Cookie": sessionCookie(request, token, deps.sessionTtlMs),
    });
  }

  async function handleLoginSecondStep(request: Request, info: RequestInfo) {
    const pending = pendingLogins.read(
      parseCookies(request.headers.get("Cookie")).get(
        pendingCookieName(request),
      ),
    );
    const user = pending ? deps.auth.findUserById(pending.userId) : undefined;
    if (!pending || !user || !deps.twoFactor) return redirect("/onprem/login");
    if (request.method === "GET") return html(twoFactorLoginPage({}));
    if (request.method !== "POST") return apiError(405, "INVALID_REQUEST", "");
    if (!isSameOrigin(request))
      return html(messagePage("無法登入", "請求來源不正確。"), 403);
    const form = await readForm(request);
    if (!form) return html(messagePage("無法登入", "表單格式不正確。"), 400);

    const subjects = [
      `user:${user.username.toLowerCase()}`,
      `addr:${clientAddress(request, info)}`,
    ];
    const locked = Math.max(
      ...subjects.map((subject) => deps.auth.lockedForSeconds(subject)),
    );
    if (locked > 0)
      return html(
        twoFactorLoginPage({
          error: `驗證失敗次數過多，請在 ${Math.ceil(locked / 60)} 分鐘後再試。`,
        }),
        429,
      );
    const method = deps.twoFactor.verify(user.id, form.get("code") ?? "");
    if (!method) {
      for (const subject of subjects) deps.auth.recordLoginFailure(subject);
      deps.log?.({ event: "onprem_two_factor_failed" });
      return html(
        twoFactorLoginPage({ error: "驗證碼不正確，或已經使用過。" }),
        401,
      );
    }
    for (const subject of subjects) deps.auth.clearLoginFailures(subject);
    if (method === "backup")
      deps.log?.({
        event: "onprem_backup_code_used",
        remaining: deps.twoFactor.remainingBackupCodes(user.id),
      });
    const token = deps.auth.createSession(
      user.id,
      deps.sessionTtlMs,
      request.headers.get("User-Agent") ?? undefined,
    );
    const headers = new Headers({
      Location: safeNextPath(pending.next),
      "Cache-Control": "no-store",
    });
    headers.append(
      "Set-Cookie",
      sessionCookie(request, token, deps.sessionTtlMs),
    );
    headers.append("Set-Cookie", pendingCookie(request, "", 0));
    return new Response(null, { status: 303, headers });
  }

  async function handleTwoFactorSettings(
    request: Request,
    pathname: string,
    user: User,
  ) {
    const store = deps.twoFactor;
    if (!store) return apiError(404, "NOT_FOUND", "Not found.");
    const render = (
      extra: {
        error?: string;
        notice?: string;
        newBackupCodes?: string[];
      } = {},
      status = 200,
    ) => {
      const secret = store.pendingSecret(user.id);
      return html(
        twoFactorSettingsPage({
          username: user.username,
          enabled: store.isEnabled(user.id),
          pending: secret
            ? {
                secret,
                uri: otpauthUri({
                  secret,
                  account: user.username,
                  issuer: "ALL SET",
                }),
              }
            : undefined,
          remainingBackupCodes: store.remainingBackupCodes(user.id),
          ...extra,
        }),
        status,
      );
    };
    if (request.method === "GET" && pathname === "/onprem/account/2fa")
      return render();
    if (request.method !== "POST") return apiError(405, "INVALID_REQUEST", "");
    if (!isSameOrigin(request))
      return render({ error: "請求來源不正確。" }, 403);
    const form = await readForm(request);
    if (!form) return render({ error: "表單格式不正確。" }, 400);
    const passwordOk = () =>
      deps.auth.checkPassword(user.username, form.get("password") ?? "") !==
      undefined;

    if (pathname === "/onprem/account/2fa/begin") {
      if (store.isEnabled(user.id))
        return render({ error: "雙重驗證已經啟用。" }, 400);
      if (!passwordOk()) return render({ error: "密碼不正確。" }, 403);
      store.beginEnrollment(user.id);
      return render();
    }
    if (pathname === "/onprem/account/2fa/cancel") {
      if (!store.isEnabled(user.id)) store.disable(user.id);
      return render({ notice: "已取消設定。" });
    }
    if (pathname === "/onprem/account/2fa/confirm") {
      const codes = store.confirmEnrollment(user.id, form.get("code") ?? "");
      if (!codes)
        return render(
          { error: "驗證碼不正確。請確認手機時間正確後再試一次。" },
          400,
        );
      deps.log?.({ event: "onprem_two_factor_enabled" });
      // 其他瀏覽器是只用密碼登入的；既有的權杖與授權不經過第二步驟。
      deps.auth.deleteOtherSessions(user.id, sessionToken(request));
      const revoked =
        form.get("keep_credentials") === "on"
          ? undefined
          : revokeIssuedCredentials(user.id);
      return render({
        notice: revoked
          ? `雙重驗證已啟用。其他瀏覽器已登出；已撤銷 ${revoked.tokens} 組存取權杖與 ${revoked.grants} 個應用程式授權。`
          : "雙重驗證已啟用。其他瀏覽器已登出；既有的存取權杖與應用程式授權依你的選擇保留。",
        newBackupCodes: codes,
      });
    }
    if (
      pathname === "/onprem/account/2fa/backup-codes" ||
      pathname === "/onprem/account/2fa/disable"
    ) {
      if (!store.isEnabled(user.id))
        return render({ error: "雙重驗證尚未啟用。" }, 400);
      if (!passwordOk()) return render({ error: "密碼不正確。" }, 403);
      if (!store.verify(user.id, form.get("code") ?? ""))
        return render({ error: "驗證碼不正確，或已經使用過。" }, 403);
      if (pathname.endsWith("/disable")) {
        store.disable(user.id);
        deps.log?.({ event: "onprem_two_factor_disabled" });
        return render({ notice: "雙重驗證已停用。" });
      }
      const codes = store.regenerateBackupCodes(user.id);
      return render({ notice: "已產生新的備援碼。", newBackupCodes: codes });
    }
    return apiError(404, "NOT_FOUND", "Not found.");
  }

  function handleLogout(request: Request) {
    // 登出只會讓自己的 session 失效；GET 也允許，供既有的登出連結使用。
    if (request.method === "POST" && !isSameOrigin(request))
      return apiError(403, "UNAUTHORIZED", "Cross-site request rejected.");
    const token = sessionToken(request);
    if (token) deps.auth.deleteSession(token);
    return redirect("/onprem/login", {
      "Set-Cookie": sessionCookie(request, "", 0),
    });
  }

  /**
   * 憑證變更（改密碼、啟用雙重驗證）之後，先前發出的長期憑證不再可信：
   * 它們可能是在帳號被盜用期間建立的，而且不經過登入流程。
   */
  function revokeIssuedCredentials(userId: string) {
    const tokens = deps.auth.revokeAllApiTokens(userId);
    const grants = deps.oauth?.revokeAllUserGrants(userId) ?? 0;
    deps.log?.({ event: "onprem_credentials_revoked", tokens, grants });
    return { tokens, grants };
  }

  /** 敏感操作前重新確認身分：密碼，啟用雙重驗證時再加上驗證碼。 */
  function reauthenticate(
    user: { id: string; username: string },
    form: { get(name: string): string | null },
  ): string | undefined {
    if (
      !deps.auth.checkPassword(
        user.username,
        form.get("current_password") ?? "",
      )
    )
      return "目前的密碼不正確。";
    if (
      deps.twoFactor?.isEnabled(user.id) &&
      !deps.twoFactor.verify(user.id, form.get("code") ?? "")
    )
      return "驗證碼不正確，或已經使用過。";
    return undefined;
  }

  async function handleAccount(request: Request, pathname: string) {
    const user = sessionUser(request);
    if (!user)
      return redirect(
        `/onprem/login?next=${encodeURIComponent("/onprem/account")}`,
      );
    if (pathname.startsWith("/onprem/account/2fa"))
      return handleTwoFactorSettings(request, pathname, user);
    const url = new URL(request.url);
    const mcpUrl = `${deps.publicUrl?.origin ?? url.origin}/mcp`;
    const render = (
      extra: { error?: string; notice?: string; newToken?: string } = {},
      status = 200,
    ) =>
      html(
        accountPage({
          username: user.username,
          tokens: deps.auth.listApiTokens(user.id),
          grants: deps.oauth?.listGrants(user.id) ?? [],
          twoFactorEnabled: deps.twoFactor?.isEnabled(user.id) ?? false,
          mcpUrl,
          mcpEnabled: deps.mcpEnabled,
          ...extra,
        }),
        status,
      );

    if (request.method === "GET" && pathname === "/onprem/account")
      return render();
    if (request.method !== "POST") return apiError(405, "INVALID_REQUEST", "");
    if (!isSameOrigin(request))
      return render({ error: "請求來源不正確。" }, 403);
    const form = await readForm(request);
    if (!form) return render({ error: "表單格式不正確。" }, 400);

    if (pathname === "/onprem/account/tokens") {
      const name = (form.get("name") ?? "").trim();
      if (!name) return render({ error: "請輸入權杖名稱。" }, 400);
      const scopes = form
        .getAll("scope")
        .filter((scope): scope is TokenScope =>
          (TOKEN_SCOPES as readonly string[]).includes(scope),
        );
      const days = Number(form.get("expires") ?? "90");
      const expiresAt =
        Number.isFinite(days) && days > 0
          ? Date.now() + Math.min(days, 3650) * 86_400_000
          : null;
      // 能寫入或觸發銀行登入的權杖一定要有期限；不過期只開放給唯讀權杖。
      if (expiresAt === null && scopes.length > 0)
        return render(
          { error: "含「同步」或「寫入」權限的權杖必須設定有效期限。" },
          400,
        );
      // 已登入的瀏覽器不足以建立長期憑證：再確認一次身分。
      const problem = reauthenticate(user, form);
      if (problem) return render({ error: problem }, 403);
      const created = deps.auth.createApiToken(
        user.id,
        name,
        scopes,
        expiresAt,
      );
      deps.log?.({ event: "onprem_api_token_created", tokenId: created.id });
      return render({ newToken: created.token });
    }
    if (pathname === "/onprem/account/tokens/revoke") {
      const revoked = deps.auth.revokeApiToken(form.get("id") ?? "");
      return render(
        revoked ? { notice: "權杖已撤銷。" } : { error: "找不到這組權杖。" },
        revoked ? 200 : 404,
      );
    }
    if (pathname === "/onprem/account/grants/revoke") {
      const revoked =
        deps.oauth?.revokeUserGrant(user.id, form.get("id") ?? "") ?? false;
      if (revoked) deps.log?.({ event: "onprem_oauth_grant_revoked_by_user" });
      return render(
        revoked
          ? { notice: "已撤銷這個應用程式的存取權。" }
          : { error: "找不到這筆授權。" },
        revoked ? 200 : 404,
      );
    }
    if (pathname === "/onprem/account/password") {
      if (!deps.auth.checkPassword(user.username, form.get("current") ?? ""))
        return render({ error: "目前的密碼不正確。" }, 403);
      const password = form.get("password") ?? "";
      const passwordError = validatePassword(password);
      if (passwordError) return render({ error: passwordError }, 400);
      if (password !== (form.get("confirm") ?? ""))
        return render({ error: "兩次輸入的新密碼不一致。" }, 400);
      deps.auth.setPassword(user.id, password);
      deps.log?.({ event: "onprem_password_changed" });
      if (form.get("keep_credentials") !== "on")
        revokeIssuedCredentials(user.id);
      const token = deps.auth.createSession(
        user.id,
        deps.sessionTtlMs,
        request.headers.get("User-Agent") ?? undefined,
      );
      return redirect("/onprem/account", {
        "Set-Cookie": sessionCookie(request, token, deps.sessionTtlMs),
      });
    }
    return apiError(404, "NOT_FOUND", "Not found.");
  }

  // ---- 身分驗證 ------------------------------------------------------------

  function authenticate(
    request: Request,
    isMcp: boolean,
  ): Identity | undefined {
    const authorization = request.headers.get("Authorization");
    if (authorization) {
      const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
      if (match?.[1]!.startsWith(ACCESS_TOKEN_PREFIX)) {
        // OAuth access token 綁定在這台主機的 /mcp（RFC 8707），不能用來呼叫 /api。
        const granted = isMcp
          ? deps.oauth?.findAccessToken(match[1]!)
          : undefined;
        return granted &&
          granted.resource === `${externalOrigin(request)}${MCP_RESOURCE_PATH}`
          ? {
              username: granted.user.username,
              kind: "token",
              scopes: granted.scopes,
            }
          : undefined;
      }
      const found = match ? deps.auth.findApiToken(match[1]!) : undefined;
      // 帶了 Authorization 卻無效時直接拒絕，不退回使用 Cookie。
      return found
        ? { username: found.user.username, kind: "token", scopes: found.scopes }
        : undefined;
    }
    const user = sessionUser(request);
    return user
      ? { username: user.username, kind: "session", scopes: [...TOKEN_SCOPES] }
      : undefined;
  }

  function withSecurityHeaders(
    request: Request,
    response: Response,
    pathname: string,
  ) {
    // 304 等回應的標頭可能不可變；一律複製後再補。
    const headers = new Headers(response.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Referrer-Policy", "same-origin");
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    if (isSecure(request))
      headers.set("Strict-Transport-Security", "max-age=31536000");
    // 金融資料不應留在共用快取或代理伺服器。
    if (
      (pathname.startsWith("/api/") || pathname.startsWith("/mcp")) &&
      !headers.has("Cache-Control")
    )
      headers.set("Cache-Control", "no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  async function route(request: Request, info: RequestInfo): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    // 容器健康檢查；不含任何資料。
    if (pathname === "/onprem/health") {
      const health = deps.health();
      return new Response(
        JSON.stringify({ status: health.ok ? "ok" : "unhealthy" }),
        {
          status: health.ok ? 200 : 503,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          },
        },
      );
    }

    // DNS rebinding 防護：只回應使用者明確允許的主機名稱。
    if (
      !deps.allowedHosts.has("*") &&
      !deps.allowedHosts.has(url.hostname.toLowerCase())
    ) {
      deps.log?.({ event: "onprem_host_rejected" });
      return new Response(
        "This host name is not allowed. Add it to ALLSET_ALLOWED_HOSTS or set ALLSET_PUBLIC_URL.\n",
        { status: 421, headers: { "Content-Type": "text/plain" } },
      );
    }

    const isMcpPath = pathname === "/mcp" || pathname.startsWith("/mcp/");
    const isOAuthPath =
      pathname.startsWith("/onprem/oauth/") ||
      pathname.startsWith("/.well-known/oauth-");
    // 遠端 MCP 存取預設關閉：只有本機可以使用 MCP 與它的授權端點。
    // Host 標頭由用戶端決定，不能單獨當作依據（反向代理也常把它改寫成 127.0.0.1），
    // 所以同時要求：連線來源是本機、而且請求沒有經過代理伺服器。
    if ((isMcpPath || isOAuthPath) && !deps.mcpRemoteEnabled) {
      const peer = normalizeAddress(info.remoteAddress);
      const local =
        LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase()) &&
        peer !== undefined &&
        (isLoopbackAddress(peer) || deps.mcpLocalPeers?.has(peer) === true) &&
        !PROXY_HEADERS.some((name) => request.headers.has(name));
      if (!local) {
        deps.log?.({ event: "onprem_remote_mcp_rejected" });
        return apiError(
          403,
          "UNAUTHORIZED",
          "Remote MCP access is disabled on this deployment (ALLSET_MCP_REMOTE_ENABLED=false).",
        );
      }
    }
    if (isOAuthPath) {
      const handled =
        deps.mcpEnabled && oauth ? await oauth.handle(request, url) : undefined;
      return handled ?? apiError(404, "NOT_FOUND", "Not found.");
    }

    if (pathname === "/onprem/setup") return handleSetup(request);
    if (pathname === "/onprem/login") return handleLogin(request, info);
    if (pathname === "/onprem/login/2fa")
      return handleLoginSecondStep(request, info);
    if (pathname === "/onprem/logout" || pathname === "/cdn-cgi/access/logout")
      return handleLogout(request);
    if (
      pathname === "/onprem/account" ||
      pathname.startsWith("/onprem/account/")
    )
      return handleAccount(request, pathname);
    if (pathname.startsWith("/onprem/"))
      return apiError(404, "NOT_FOUND", "Not found.");

    const isApi = pathname.startsWith("/api/") || pathname === "/api";
    const isMcp = pathname === "/mcp" || pathname.startsWith("/mcp/");
    if (isMcp && !deps.mcpEnabled)
      return apiError(404, "NOT_FOUND", "MCP is disabled on this deployment.");

    if (!deps.auth.hasUsers()) {
      return isApi || isMcp
        ? apiError(503, "UNAUTHORIZED", "Initial setup has not been completed.")
        : redirect("/onprem/setup");
    }

    const forwardedHeaders = new Headers(request.headers);
    // 內部憑證只能由主機層產生。
    forwardedHeaders.delete(ASSERTION_HEADER);

    if ((method === "GET" || method === "HEAD") && PUBLIC_ASSETS.has(pathname))
      return deps.forward(new Request(request, { headers: forwardedHeaders }));

    const identity = authenticate(request, isMcp);
    if (!identity) {
      const wantsPage =
        !isApi &&
        !isMcp &&
        method === "GET" &&
        (request.headers.get("Accept") ?? "").includes("text/html");
      if (wantsPage)
        return redirect(
          `/onprem/login?next=${encodeURIComponent(pathname + url.search)}`,
        );
      const response = apiError(
        401,
        "UNAUTHORIZED",
        "Authentication is required.",
      );
      response.headers.set(
        "WWW-Authenticate",
        isMcp && oauth
          ? oauth.challenge(
              request,
              request.headers.has("Authorization")
                ? "invalid_token"
                : undefined,
            )
          : 'Bearer realm="all-set"',
      );
      return response;
    }

    if (identity.kind === "session") {
      if (!SAFE_METHODS.has(method) && !isSameOrigin(request))
        return apiError(403, "UNAUTHORIZED", "Cross-site request rejected.");
    } else if (!isRequestAllowed(identity, method, pathname)) {
      return apiError(
        403,
        "UNAUTHORIZED",
        "This API token is not allowed to perform this operation (missing scope).",
      );
    }

    // OAuth 的 MCP 工具呼叫：工具在 Worker 內部轉呼叫 /api 時若因缺少 scope 被拒絕，
    // 上游只會把它包成工具的錯誤文字（HTTP 200）。照 MCP 授權規範，這種情況應該回
    // 403 insufficient_scope，支援的用戶端才會帶使用者回到同意頁要求更多權限。
    const stepUp =
      isMcp &&
      oauth &&
      method === "POST" &&
      identity.kind === "token" &&
      /^Bearer\s+(\S+)$/i
        .exec((request.headers.get("Authorization") ?? "").trim())?.[1]
        ?.startsWith(ACCESS_TOKEN_PREFIX)
        ? randomUUID()
        : undefined;

    forwardedHeaders.set(
      ASSERTION_HEADER,
      deps.authority.issue(stepUp ? { ...identity, stepUp } : identity),
    );
    // Bearer token 已在主機層驗證完畢，不需要再傳給應用程式。
    forwardedHeaders.delete("Authorization");
    const forwarded = deps.forward(
      new Request(request, {
        headers: forwardedHeaders,
        ...(request.body ? { duplex: "half" } : {}),
      } as RequestInit),
    );
    if (!stepUp || !oauth) return forwarded;

    try {
      const response = await forwarded;
      // 必須等工具執行完才知道有沒有被拒絕；上游的 MCP 是無狀態的，每個 POST 都會結束。
      const body = await response.arrayBuffer();
      const missing = deps.authority.takeDenial(stepUp);
      if (!missing)
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      const denied = apiError(
        403,
        "UNAUTHORIZED",
        `This operation requires additional permission: ${missing.join(", ")}.`,
      );
      denied.headers.set(
        "WWW-Authenticate",
        oauth.challenge(request, "insufficient_scope", [
          ...identity.scopes,
          ...missing,
        ]),
      );
      return denied;
    } finally {
      deps.authority.takeDenial(stepUp);
    }
  }

  return async function handle(
    request: Request,
    info: RequestInfo = {},
  ): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      return withSecurityHeaders(request, await route(request, info), pathname);
    } catch (error) {
      console.error("[onprem] unhandled host error:", error);
      return withSecurityHeaders(
        request,
        apiError(500, "INTERNAL_ERROR", "An unexpected error occurred."),
        pathname,
      );
    }
  };
}

export { safeEqual };
