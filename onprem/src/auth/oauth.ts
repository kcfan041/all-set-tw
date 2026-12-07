// MCP 的 OAuth 2.1 授權伺服器（內建、完全在地端執行，不依賴任何外部身分服務）。
//
// 依 MCP Authorization 規範實作：
//   - RFC 9728 Protected Resource Metadata：/.well-known/oauth-protected-resource[/mcp]
//   - RFC 8414 Authorization Server Metadata：/.well-known/oauth-authorization-server
//   - RFC 7591 Dynamic Client Registration：POST /onprem/oauth/register
//   - Authorization Code + PKCE（只接受 S256）：/onprem/oauth/authorize
//   - Token 與 refresh（rotation）：POST /onprem/oauth/token
//   - RFC 7009 撤銷：POST /onprem/oauth/revoke
//   - RFC 8707 Resource Indicators：token 綁定到這台主機的 /mcp，不能拿去呼叫 /api
//   - RFC 9207：授權回應帶 iss
//
// 授權頁需要使用者已登入（若啟用雙重驗證，也已通過）。scope 預設只有 read；
// sync 與 write 必須由用戶端要求、且使用者在同意頁主動勾選才會授予。
import { escapeHtml, page } from "./pages";
import {
  OAuthRegistrationLimitError,
  type ClientAuthMethod,
  type OAuthClient,
  type OAuthStore,
} from "./oauth-store";
import { TOKEN_SCOPES, parseScopes, type TokenScope, type User } from "./store";

export const OAUTH_PATHS = {
  register: "/onprem/oauth/register",
  authorize: "/onprem/oauth/authorize",
  token: "/onprem/oauth/token",
  revoke: "/onprem/oauth/revoke",
  protectedResource: "/.well-known/oauth-protected-resource",
  authorizationServer: "/.well-known/oauth-authorization-server",
} as const;

export const MCP_RESOURCE_PATH = "/mcp";

export type OAuthKit = {
  store: OAuthStore;
  html: (
    body: string,
    status?: number,
    headers?: Record<string, string>,
  ) => Response;
  redirect: (location: string, headers?: Record<string, string>) => Response;
  readForm: (request: Request) => Promise<URLSearchParams | undefined>;
  isSameOrigin: (request: Request) => boolean;
  sessionUser: (request: Request) => User | undefined;
  /** 用戶端看到的 origin（scheme + host），用來組 issuer 與 resource。 */
  externalOrigin: (request: Request) => string;
  log?: (event: Record<string, unknown>) => void;
};

const SCOPE_DESCRIPTIONS: Record<TokenScope, string> = {
  read: "讀取：查詢餘額、交易、發票、投資與同步狀態",
  sync: "同步：觸發資料來源同步（會以你儲存的憑證登入銀行）",
  write: "寫入：修改分類、規則、手動記錄與資料來源設定",
};

const BLOCKED_REDIRECT_SCHEMES = new Set([
  "javascript:",
  "data:",
  "file:",
  "blob:",
  "vbscript:",
  "about:",
  "ftp:",
  "ws:",
  "wss:",
]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const JSON_BODY_LIMIT = 16 * 1024;
const REGISTRATION_WINDOW_MS = 10 * 60 * 1000;
const REGISTRATION_LIMIT = 20;

const CORS_HEADERS = {
  // 這些端點不使用 Cookie，回應也不含使用者資料以外的秘密；瀏覽器型的 MCP 用戶端需要跨來源呼叫。
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, MCP-Protocol-Version",
  "Access-Control-Max-Age": "600",
};

function json(body: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      ...CORS_HEADERS,
      ...headers,
    },
  });
}

function oauthError(error: string, description: string, status = 400) {
  return json(
    { error, error_description: description },
    status,
    status === 401 ? { "WWW-Authenticate": "Basic" } : undefined,
  );
}

/** 重新導向 URI 的規則：https，或 loopback 上的 http，或原生應用程式的自訂 scheme。 */
export function validateRedirectUri(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 2000)
    return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.hash) return undefined;
  if (BLOCKED_REDIRECT_SCHEMES.has(url.protocol)) return undefined;
  if (url.protocol === "http:")
    return LOOPBACK_HOSTS.has(url.hostname) ? value : undefined;
  if (url.protocol === "https:") return url.username ? undefined : value;
  // 自訂 scheme（例如 cursor://、vscode://）。
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) ? value : undefined;
}

/** 比對授權請求的 redirect_uri：必須完全相同；loopback 的 port 可以不同（RFC 8252）。 */
export function matchRedirectUri(client: OAuthClient, requested: string) {
  if (client.redirectUris.includes(requested)) return true;
  let target: URL;
  try {
    target = new URL(requested);
  } catch {
    return false;
  }
  if (target.protocol !== "http:" || !LOOPBACK_HOSTS.has(target.hostname))
    return false;
  return client.redirectUris.some((registered) => {
    try {
      const candidate = new URL(registered);
      return (
        candidate.protocol === "http:" &&
        candidate.hostname === target.hostname &&
        candidate.pathname === target.pathname &&
        candidate.search === target.search
      );
    } catch {
      return false;
    }
  });
}

function requestedScopes(value: string | null): TokenScope[] {
  return parseScopes(value ?? "");
}

export function createOAuthRoutes(kit: OAuthKit) {
  const registrations: number[] = [];

  const resourceFor = (request: Request) =>
    `${kit.externalOrigin(request)}${MCP_RESOURCE_PATH}`;

  function metadata(request: Request) {
    const issuer = kit.externalOrigin(request);
    return {
      issuer,
      authorization_endpoint: `${issuer}${OAUTH_PATHS.authorize}`,
      token_endpoint: `${issuer}${OAUTH_PATHS.token}`,
      registration_endpoint: `${issuer}${OAUTH_PATHS.register}`,
      revocation_endpoint: `${issuer}${OAUTH_PATHS.revoke}`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
        "client_secret_basic",
      ],
      revocation_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
        "client_secret_basic",
      ],
      scopes_supported: [...TOKEN_SCOPES],
      authorization_response_iss_parameter_supported: true,
      service_documentation: `${issuer}/onprem/account`,
    };
  }

  function protectedResource(request: Request) {
    return {
      resource: resourceFor(request),
      authorization_servers: [kit.externalOrigin(request)],
      scopes_supported: [...TOKEN_SCOPES],
      bearer_methods_supported: ["header"],
      resource_name: "ALL SET",
    };
  }

  /**
   * /mcp 的 WWW-Authenticate。401 時讓用戶端找到授權伺服器，只提示 read（最小權限）；
   * 403 insufficient_scope 時帶上這次操作需要的 scope，讓用戶端發起權限升級（step-up）。
   */
  function challenge(
    request: Request,
    error?: string,
    scopes: readonly TokenScope[] = ["read"],
  ) {
    const parts = [
      'Bearer realm="all-set"',
      `resource_metadata="${kit.externalOrigin(request)}${OAUTH_PATHS.protectedResource}${MCP_RESOURCE_PATH}"`,
      `scope="${TOKEN_SCOPES.filter((scope) => scopes.includes(scope)).join(" ")}"`,
    ];
    if (error) parts.push(`error="${error}"`);
    return parts.join(", ");
  }

  // ---- Dynamic Client Registration -----------------------------------------

  async function register(request: Request) {
    const now = Date.now();
    while (
      registrations.length &&
      now - registrations[0]! > REGISTRATION_WINDOW_MS
    )
      registrations.shift();
    if (registrations.length >= REGISTRATION_LIMIT)
      return oauthError(
        "temporarily_unavailable",
        "Too many registrations.",
        429,
      );

    const text = await request.text();
    if (text.length > JSON_BODY_LIMIT)
      return oauthError("invalid_client_metadata", "Request is too large.");
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      )
        throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return oauthError(
        "invalid_client_metadata",
        "Body must be a JSON object.",
      );
    }

    const redirects = body.redirect_uris;
    if (
      !Array.isArray(redirects) ||
      redirects.length === 0 ||
      redirects.length > 10
    )
      return oauthError(
        "invalid_redirect_uri",
        "redirect_uris must list 1 to 10 URIs.",
      );
    const redirectUris: string[] = [];
    for (const candidate of redirects) {
      const valid = validateRedirectUri(candidate);
      if (!valid)
        return oauthError(
          "invalid_redirect_uri",
          "Each redirect URI must be https, http on loopback, or a private-use scheme, without a fragment.",
        );
      redirectUris.push(valid);
    }

    const grantTypes = Array.isArray(body.grant_types)
      ? body.grant_types
      : undefined;
    if (grantTypes && !grantTypes.includes("authorization_code"))
      return oauthError(
        "invalid_client_metadata",
        "Only the authorization_code grant is supported.",
      );
    const responseTypes = Array.isArray(body.response_types)
      ? body.response_types
      : undefined;
    if (responseTypes && !responseTypes.includes("code"))
      return oauthError(
        "invalid_client_metadata",
        "Only the code response type is supported.",
      );

    const requestedMethod = body.token_endpoint_auth_method;
    const authMethod: ClientAuthMethod =
      requestedMethod === "client_secret_post" ||
      requestedMethod === "client_secret_basic"
        ? requestedMethod
        : "none";
    const rawName =
      typeof body.client_name === "string" ? body.client_name : "";
    // 名稱會顯示在同意頁：去掉控制字元並限制長度。
    const clientName =
      // oxlint-disable-next-line no-control-regex
      rawName
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .slice(0, 100) || "未命名的應用程式";

    let registered;
    try {
      registered = kit.store.registerClient({
        clientName,
        redirectUris,
        authMethod,
      });
    } catch (error) {
      if (error instanceof OAuthRegistrationLimitError)
        return oauthError(
          "temporarily_unavailable",
          "Client registry is full.",
          503,
        );
      throw error;
    }
    registrations.push(now);
    kit.log?.({
      event: "onprem_oauth_client_registered",
      clientId: registered.client.clientId,
    });
    return json(
      {
        client_id: registered.client.clientId,
        client_id_issued_at: Math.floor(registered.client.createdAt / 1000),
        ...(registered.clientSecret
          ? {
              client_secret: registered.clientSecret,
              client_secret_expires_at: 0,
            }
          : {}),
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: authMethod,
        scope: TOKEN_SCOPES.join(" "),
      },
      201,
    );
  }

  // ---- Authorization endpoint ----------------------------------------------

  type AuthorizationRequest = {
    client: OAuthClient;
    redirectUri: string;
    state: string | null;
    codeChallenge: string;
    scopes: TokenScope[];
    resource: string;
  };

  function redirectBack(
    request: Request,
    redirectUri: string,
    parameters: Record<string, string | null>,
  ) {
    const target = new URL(redirectUri);
    for (const [name, value] of Object.entries(parameters))
      if (value !== null) target.searchParams.set(name, value);
    target.searchParams.set("iss", kit.externalOrigin(request));
    return kit.redirect(target.toString());
  }

  /** 先驗證 client 與 redirect_uri；這兩項有問題時不能把使用者導回去，只能顯示錯誤頁。 */
  function parseAuthorization(
    request: Request,
    parameters: URLSearchParams,
  ): { ok: AuthorizationRequest } | { response: Response } {
    const fail = (message: string) => ({
      response: kit.html(
        page(
          "無法授權",
          `<h1>無法授權</h1><div class="card"><p>${escapeHtml(message)}</p><p class="hint">這個授權請求有問題，沒有授予任何權限。</p></div>`,
        ),
        400,
      ),
    });
    const client = kit.store.findClient(parameters.get("client_id") ?? "");
    if (!client) return fail("找不到這個應用程式（client_id 無效）。");
    const redirectUri = parameters.get("redirect_uri") ?? "";
    if (
      !validateRedirectUri(redirectUri) ||
      !matchRedirectUri(client, redirectUri)
    )
      return fail("重新導向網址與這個應用程式註冊的不符。");

    const state = parameters.get("state");
    const back = (error: string, description: string) => ({
      response: redirectBack(request, redirectUri, {
        error,
        error_description: description,
        state,
      }),
    });
    if (parameters.get("response_type") !== "code")
      return back(
        "unsupported_response_type",
        "Only response_type=code is supported.",
      );
    const codeChallenge = parameters.get("code_challenge") ?? "";
    if (
      parameters.get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)
    )
      return back(
        "invalid_request",
        "PKCE with code_challenge_method=S256 is required.",
      );
    const resource = parameters.get("resource") ?? resourceFor(request);
    if (resource !== resourceFor(request))
      return back(
        "invalid_target",
        "The resource parameter must identify this MCP server.",
      );
    const scopeText = parameters.get("scope");
    const scopes = requestedScopes(scopeText);
    if (
      scopeText &&
      scopeText.split(/\s+/).filter(Boolean).length !== scopes.length
    )
      return back("invalid_scope", "Unknown scope requested.");
    return {
      ok: { client, redirectUri, state, codeChallenge, scopes, resource },
    };
  }

  function consentPage(
    user: User,
    input: AuthorizationRequest,
    parameters: URLSearchParams,
  ) {
    const hidden = [
      "client_id",
      "redirect_uri",
      "response_type",
      "state",
      "code_challenge",
      "code_challenge_method",
      "scope",
      "resource",
    ]
      .filter((name) => parameters.get(name) !== null)
      .map(
        (name) =>
          `<input type="hidden" name="${name}" value="${escapeHtml(parameters.get(name)!)}">`,
      )
      .join("\n");
    const optional = (["sync", "write"] as const).filter((scope) =>
      input.scopes.includes(scope),
    );
    const target = new URL(input.redirectUri);
    const destination =
      target.protocol === "http:" || target.protocol === "https:"
        ? target.host
        : `${target.protocol}//（這台裝置上的應用程式）`;
    return page(
      "授權應用程式",
      `<h1>授權應用程式存取 ALL SET</h1>
<p class="lead">已登入：${escapeHtml(user.username)}</p>
<form class="card" method="post" action="${OAUTH_PATHS.authorize}">
<p><strong>${escapeHtml(input.client.clientName)}</strong> 要求存取你的財務資料。</p>
<p class="hint">名稱由應用程式自行提供，未經驗證。授權後會回到：<code>${escapeHtml(destination)}</code></p>
${hidden}
<fieldset class="checks" style="border:0;padding:0;margin:1rem 0 0">
<legend style="font-weight:600;padding:0">要授予的權限</legend>
<label><input type="checkbox" checked disabled> ${escapeHtml(SCOPE_DESCRIPTIONS.read)}</label>
${optional
  .map(
    (scope) =>
      `<label><input type="checkbox" name="grant_scope" value="${scope}"> ${escapeHtml(SCOPE_DESCRIPTIONS[scope])}</label>`,
  )
  .join("\n")}
</fieldset>
<p class="hint">不論勾選哪些權限，應用程式都無法讀取你儲存的銀行帳號密碼與加密金鑰。${
        optional.length > 0
          ? "「同步」與「寫入」預設不勾選；只有在你信任這個應用程式時才勾選。"
          : ""
      }你可以隨時在「帳號與存取權杖」頁面撤銷。</p>
<div class="row">
<button type="submit" name="decision" value="approve">允許</button>
<button class="secondary" type="submit" name="decision" value="deny">拒絕</button>
</div>
</form>`,
    );
  }

  /** 送出同意表單後會被導向 redirect_uri；CSP 的 form-action 必須放行它。 */
  function consentCsp(redirectUri: string) {
    const target = new URL(redirectUri);
    const source =
      target.protocol === "http:" || target.protocol === "https:"
        ? target.origin
        : target.protocol;
    return `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${source}; base-uri 'none'; frame-ancestors 'none'`;
  }

  async function authorize(request: Request, url: URL) {
    if (request.method === "GET") {
      const parsed = parseAuthorization(request, url.searchParams);
      if ("response" in parsed) return parsed.response;
      const user = kit.sessionUser(request);
      if (!user)
        return kit.redirect(
          `/onprem/login?next=${encodeURIComponent(url.pathname + url.search)}`,
        );
      return kit.html(consentPage(user, parsed.ok, url.searchParams), 200, {
        "Content-Security-Policy": consentCsp(parsed.ok.redirectUri),
      });
    }
    if (request.method !== "POST")
      return oauthError("invalid_request", "Unsupported method.", 405);

    const user = kit.sessionUser(request);
    // 同意必須來自使用者在本站頁面上的操作。
    if (!user || !kit.isSameOrigin(request))
      return kit.html(
        page(
          "無法授權",
          `<h1>無法授權</h1><div class="card"><p>請重新從應用程式開始連線。</p></div>`,
        ),
        403,
      );
    const form = await kit.readForm(request);
    if (!form)
      return kit.html(
        page(
          "無法授權",
          `<h1>無法授權</h1><div class="card"><p>表單格式不正確。</p></div>`,
        ),
        400,
      );
    const parsed = parseAuthorization(request, form);
    if ("response" in parsed) return parsed.response;
    const { client, redirectUri, state, codeChallenge, scopes, resource } =
      parsed.ok;

    if (form.get("decision") !== "approve") {
      kit.log?.({ event: "onprem_oauth_denied", clientId: client.clientId });
      return redirectBack(request, redirectUri, {
        error: "access_denied",
        error_description: "The user denied the request.",
        state,
      });
    }
    // 授予的 scope = 用戶端要求的 ∩ 使用者勾選的；read 一律包含。
    const ticked = new Set(form.getAll("grant_scope"));
    const granted = scopes.filter(
      (scope) => scope !== "read" && ticked.has(scope),
    );
    const code = kit.store.createAuthorizationCode({
      clientId: client.clientId,
      userId: user.id,
      redirectUri,
      scopes: granted,
      resource,
      codeChallenge,
    });
    kit.log?.({
      event: "onprem_oauth_authorized",
      clientId: client.clientId,
      scopes: ["read", ...granted].join(" "),
    });
    return redirectBack(request, redirectUri, { code, state });
  }

  // ---- Token endpoint --------------------------------------------------------

  function clientCredentials(request: Request, form: URLSearchParams) {
    const header = request.headers.get("Authorization");
    const basic = header ? /^Basic\s+(\S+)$/i.exec(header.trim()) : null;
    if (basic) {
      try {
        const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
        const index = decoded.indexOf(":");
        if (index > 0)
          return {
            clientId: decodeURIComponent(decoded.slice(0, index)),
            clientSecret: decodeURIComponent(decoded.slice(index + 1)),
          };
      } catch {
        return undefined;
      }
    }
    const clientId = form.get("client_id");
    return clientId
      ? { clientId, clientSecret: form.get("client_secret") ?? undefined }
      : undefined;
  }

  function authenticateClient(request: Request, form: URLSearchParams) {
    const credentials = clientCredentials(request, form);
    const client = credentials
      ? kit.store.findClient(credentials.clientId)
      : undefined;
    if (!client) return undefined;
    if (
      client.authMethod !== "none" &&
      !kit.store.verifyClientSecret(client.clientId, credentials!.clientSecret)
    )
      return undefined;
    return client;
  }

  function tokenResponse(
    tokens: NonNullable<ReturnType<OAuthStore["refresh"]>>,
  ) {
    return json({
      access_token: tokens.accessToken,
      token_type: "Bearer",
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
      scope: tokens.scopes.join(" "),
    });
  }

  async function token(request: Request) {
    const form = await kit.readForm(request);
    if (!form)
      return oauthError(
        "invalid_request",
        "Body must be application/x-www-form-urlencoded.",
      );
    const client = authenticateClient(request, form);
    if (!client)
      return oauthError(
        "invalid_client",
        "Unknown client or bad credentials.",
        401,
      );

    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") {
      const code = form.get("code");
      const verifier = form.get("code_verifier");
      const redirectUri = form.get("redirect_uri");
      if (!code || !verifier || !redirectUri)
        return oauthError(
          "invalid_request",
          "code, code_verifier and redirect_uri are required.",
        );
      const tokens = kit.store.redeemAuthorizationCode({
        code,
        clientId: client.clientId,
        redirectUri,
        codeVerifier: verifier,
        resource: form.get("resource") ?? undefined,
      });
      if (!tokens)
        return oauthError(
          "invalid_grant",
          "The authorization code is invalid, expired or already used.",
        );
      return tokenResponse(tokens);
    }
    if (grantType === "refresh_token") {
      const refreshToken = form.get("refresh_token");
      if (!refreshToken)
        return oauthError("invalid_request", "refresh_token is required.");
      const scopeText = form.get("scope");
      const tokens = kit.store.refresh({
        refreshToken,
        clientId: client.clientId,
        scopes: scopeText ? requestedScopes(scopeText) : undefined,
      });
      if (!tokens)
        return oauthError(
          "invalid_grant",
          "The refresh token is invalid, expired or revoked.",
        );
      return tokenResponse(tokens);
    }
    return oauthError(
      "unsupported_grant_type",
      "Use authorization_code or refresh_token.",
    );
  }

  async function revoke(request: Request) {
    const form = await kit.readForm(request);
    if (!form)
      return oauthError(
        "invalid_request",
        "Body must be application/x-www-form-urlencoded.",
      );
    const client = authenticateClient(request, form);
    if (!client)
      return oauthError(
        "invalid_client",
        "Unknown client or bad credentials.",
        401,
      );
    const value = form.get("token");
    if (value && kit.store.revokeByToken(value, client.clientId))
      kit.log?.({ event: "onprem_oauth_revoked", clientId: client.clientId });
    // RFC 7009：不論 token 是否存在都回 200。
    return json({});
  }

  /** 處理 OAuth 相關路徑；不是 OAuth 路徑時回傳 undefined。 */
  async function handle(
    request: Request,
    url: URL,
  ): Promise<Response | undefined> {
    const { pathname } = url;
    const method = request.method.toUpperCase();
    const isMetadata =
      pathname === OAUTH_PATHS.authorizationServer ||
      pathname === OAUTH_PATHS.protectedResource ||
      pathname === `${OAUTH_PATHS.protectedResource}${MCP_RESOURCE_PATH}`;
    const isJsonEndpoint =
      isMetadata ||
      pathname === OAUTH_PATHS.register ||
      pathname === OAUTH_PATHS.token ||
      pathname === OAUTH_PATHS.revoke;
    if (!isJsonEndpoint && pathname !== OAUTH_PATHS.authorize) return undefined;

    if (isJsonEndpoint && method === "OPTIONS")
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (isMetadata) {
      if (method !== "GET")
        return oauthError("invalid_request", "Unsupported method.", 405);
      return json(
        pathname === OAUTH_PATHS.authorizationServer
          ? metadata(request)
          : protectedResource(request),
        200,
        { "Cache-Control": "public, max-age=300" },
      );
    }
    if (pathname === OAUTH_PATHS.authorize) return authorize(request, url);
    if (method !== "POST")
      return oauthError("invalid_request", "Unsupported method.", 405);
    if (pathname === OAUTH_PATHS.register) return register(request);
    if (pathname === OAUTH_PATHS.token) return token(request);
    return revoke(request);
  }

  return { handle, challenge, resourceFor };
}
