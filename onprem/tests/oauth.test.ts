// MCP 的 OAuth 2.1 授權流程：以一個模擬的 MCP 用戶端走完
// 探索 → 動態註冊 → 授權（PKCE）→ 換 token → 呼叫 MCP → refresh → 撤銷。
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { matchRedirectUri, validateRedirectUri } from "../src/auth/oauth";
import {
  ADMIN,
  ORIGIN,
  setUpAdministrator,
  startTestRuntime,
  TestClient,
} from "./helpers/runtime";

type Started = Awaited<ReturnType<typeof startTestRuntime>>;

const REDIRECT = "http://127.0.0.1:53682/callback";
const RESOURCE = `${ORIGIN}/mcp`;
const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

function toolCall(name: string, args: Record<string, unknown> = {}) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

async function toolResult(response: Response) {
  const text = await response.text();
  const line = text.split("\n").find((entry) => entry.startsWith("data: "));
  return JSON.parse(line ? line.slice(6) : text) as {
    result?: { isError?: boolean; content: { text: string }[] };
  };
}

describe("MCP OAuth 2.1", () => {
  let started: Started;
  let browser: TestClient;
  let origin = ORIGIN;

  const start = async (overrides: Record<string, string> = {}) => {
    started = await startTestRuntime(overrides);
    browser = await setUpAdministrator(started.runtime);
  };
  beforeEach(async () => {
    origin = ORIGIN;
    await start();
  });
  afterEach(() => started.dispose());

  /** 不帶 Cookie 的請求：代表 MCP 用戶端自己發出的 HTTP 呼叫。 */
  const client = (pathname: string, init: RequestInit = {}) => {
    const url = new URL(pathname, origin);
    return started.runtime.handler(
      new Request(url, {
        ...init,
        headers: {
          Host: url.host,
          ...(init.headers as Record<string, string>),
        },
      }),
    );
  };
  const form = (
    pathname: string,
    fields: Record<string, string>,
    headers = {},
  ) =>
    client(pathname, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
    });

  const register = async (metadata: Record<string, unknown> = {}) => {
    const response = await client("/onprem/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "測試用 MCP 用戶端",
        redirect_uris: [REDIRECT],
        ...metadata,
      }),
    });
    return {
      response,
      body: (await response.clone().json()) as Record<string, string>,
    };
  };

  /** 使用者在瀏覽器中同意授權，回傳重新導向網址上的參數。 */
  const authorize = async (
    clientId: string,
    challenge: string,
    options: {
      scope?: string;
      tick?: string[];
      decision?: string;
      state?: string;
    } = {},
  ) => {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: options.state ?? "st-123",
      resource: `${origin}/mcp`,
      ...(options.scope ? { scope: options.scope } : {}),
    });
    const consent = await browser.request(`/onprem/oauth/authorize?${query}`);
    const fields: Record<string, string | string[]> = Object.fromEntries(query);
    fields.decision = options.decision ?? "approve";
    if (options.tick) fields.grant_scope = options.tick;
    const decided = await browser.form("/onprem/oauth/authorize", fields);
    const location = decided.headers.get("Location");
    return {
      consent,
      decided,
      parameters: location
        ? new URL(location).searchParams
        : new URLSearchParams(),
      location,
    };
  };

  const exchange = (clientId: string, code: string, verifier: string) =>
    form("/onprem/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      resource: `${origin}/mcp`,
    });

  /** 完整走一次授權，回傳 token。 */
  const connect = async (options: { scope?: string; tick?: string[] } = {}) => {
    const { body } = await register();
    const { verifier, challenge } = pkce();
    const { parameters } = await authorize(body.client_id!, challenge, options);
    const tokens = (await (
      await exchange(body.client_id!, parameters.get("code")!, verifier)
    ).json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
      scope: string;
      token_type: string;
    };
    return { clientId: body.client_id!, tokens };
  };

  const mcp = (accessToken: string, body: string) =>
    client("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${accessToken}` },
      body,
    });

  it("用戶端可由 401 一路探索到授權伺服器（RFC 9728／8414）", async () => {
    const unauthorized = await client("/mcp", {
      method: "POST",
      headers: MCP_HEADERS,
      body: toolCall("whoami"),
    });
    expect(unauthorized.status).toBe(401);
    const challenge = unauthorized.headers.get("WWW-Authenticate")!;
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)![1]!;
    expect(metadataUrl).toBe(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    );

    const resource = (await (
      await client(new URL(metadataUrl).pathname)
    ).json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(resource).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [ORIGIN],
      scopes_supported: ["read", "write", "sync"],
    });
    // 沒有路徑後綴的位置也可以取得。
    expect((await client("/.well-known/oauth-protected-resource")).status).toBe(
      200,
    );

    const server = (await (
      await client("/.well-known/oauth-authorization-server")
    ).json()) as Record<string, unknown>;
    expect(server).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/onprem/oauth/authorize`,
      token_endpoint: `${ORIGIN}/onprem/oauth/token`,
      registration_endpoint: `${ORIGIN}/onprem/oauth/register`,
      revocation_endpoint: `${ORIGIN}/onprem/oauth/revoke`,
      code_challenge_methods_supported: ["S256"],
      grant_types_supported: ["authorization_code", "refresh_token"],
    });
    // 瀏覽器型的用戶端需要 CORS。
    const preflight = await client("/onprem/oauth/token", {
      method: "OPTIONS",
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("完整流程：註冊 → 同意 → PKCE 換 token → 以 token 查詢 MCP", async () => {
    const { response, body } = await register();
    expect(response.status).toBe(201);
    expect(body).toMatchObject({ token_endpoint_auth_method: "none" });
    expect(body.client_secret).toBeUndefined();

    const { verifier, challenge } = pkce();
    const { consent, decided, parameters } = await authorize(
      body.client_id!,
      challenge,
    );
    expect(consent.status).toBe(200);
    const page = await consent.text();
    expect(page).toContain("測試用 MCP 用戶端");
    expect(page).toContain("未經驗證");
    // 同意頁的 CSP 只多放行這次的重新導向目的地。
    expect(consent.headers.get("Content-Security-Policy")).toContain(
      "form-action 'self' http://127.0.0.1:53682",
    );
    expect(decided.status).toBe(303);
    expect(parameters.get("state")).toBe("st-123");
    expect(parameters.get("iss")).toBe(ORIGIN);

    const exchanged = await exchange(
      body.client_id!,
      parameters.get("code")!,
      verifier,
    );
    expect(exchanged.status).toBe(200);
    expect(exchanged.headers.get("Cache-Control")).toBe("no-store");
    const tokens = (await exchanged.json()) as Record<string, unknown>;
    expect(tokens).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: "read",
    });

    const overview = await toolResult(
      await mcp(
        tokens.access_token as string,
        toolCall("get_financial_overview"),
      ),
    );
    expect(overview.result?.isError).toBeFalsy();
    expect(JSON.parse(overview.result!.content[0]!.text)).toMatchObject({
      currency: "TWD",
    });
    const who = await toolResult(
      await mcp(tokens.access_token as string, toolCall("whoami")),
    );
    expect(who.result!.content[0]!.text).toContain(ADMIN.username);
  });

  it("未登入時授權頁先導向登入，不會直接發出授權碼", async () => {
    const { body } = await register();
    const { challenge } = pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: body.client_id!,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const response = await client(`/onprem/oauth/authorize?${query}`);
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toMatch(
      /^\/onprem\/login\?next=%2Fonprem%2Foauth%2Fauthorize/,
    );
    // 沒有 session 的同意表單（例如跨站偽造）被拒絕。
    const forged = await form(
      "/onprem/oauth/authorize",
      { ...Object.fromEntries(query), decision: "approve" },
      { Origin: ORIGIN },
    );
    expect(forged.status).toBe(403);
    expect(forged.headers.get("Location")).toBeNull();
  });

  it("預設只有唯讀：要求了 write 但使用者沒勾選就不會授予", async () => {
    const { tokens } = await connect({ scope: "read write sync" });
    expect(tokens.scope).toBe("read");
    const asset = {
      name: "t",
      category: "other",
      currency: "TWD",
      value: 1,
      date: "2026-12-01",
    };
    const write = toolCall("call_api", {
      method: "POST",
      path: "/manual-assets",
      body: asset,
    });
    // 缺少 scope 時回 403 insufficient_scope，並指出需要的 scope（MCP 的權限升級流程）。
    const denied = await mcp(tokens.access_token, write);
    expect(denied.status).toBe(403);
    const challenge = denied.headers.get("WWW-Authenticate")!;
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="read write"');
    expect(challenge).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    const sync = await mcp(
      tokens.access_token,
      toolCall("sync_sources", { connectorIds: ["esun"] }),
    );
    expect(sync.status).toBe(403);
    expect(sync.headers.get("WWW-Authenticate")).toContain('scope="read sync"');
    // 讀取不受影響，回應內容原樣傳回。
    const read = await mcp(tokens.access_token, toolCall("whoami"));
    expect(read.status).toBe(200);
    expect((await toolResult(read)).result?.isError).not.toBe(true);

    // 手動建立的 API token 沒有授權伺服器可以升級，維持原本的行為：工具回報錯誤。
    const created = await browser.form("/onprem/account/tokens", {
      name: "read-only",
      current_password: ADMIN.password,
    });
    const apiToken = /ast_[A-Za-z0-9_-]+/.exec(await created.text())![0];
    const viaApiToken = await mcp(apiToken, write);
    expect(viaApiToken.status).toBe(200);
    expect((await toolResult(viaApiToken)).result!.content[0]!.text).toContain(
      "UNAUTHORIZED",
    );

    // 使用者在同意頁勾選後才有寫入權限。
    const elevated = await connect({ scope: "read write", tick: ["write"] });
    expect(elevated.tokens.scope.split(" ").sort()).toEqual(["read", "write"]);
    const allowed = await toolResult(
      await mcp(elevated.tokens.access_token, write),
    );
    expect(allowed.result?.isError).toBe(false);
    // 沒有要求的 scope，即使表單被竄改勾選也不會授予。
    const tampered = await connect({ scope: "read", tick: ["write", "sync"] });
    expect(tampered.tokens.scope).toBe("read");
  });

  it("OAuth token 只能用在 /mcp，且不會洩漏已儲存的憑證", async () => {
    await browser.json("/api/connectors/max/settings", "PUT", {
      config: {
        accessKey: "synthetic-access",
        secretKey: "synthetic-oauth-secret",
      },
    });
    const { tokens } = await connect();
    const headers = { Authorization: `Bearer ${tokens.access_token}` };
    // audience 綁定：同一把 token 拿去打 /api 會被拒絕。
    expect((await client("/api/summary", { headers })).status).toBe(401);
    expect(
      (await client("/api/connectors/max/settings", { headers })).status,
    ).toBe(401);
    const viaMcp = await (
      await mcp(
        tokens.access_token,
        toolCall("query_api", { path: "/connectors/max/settings" }),
      )
    ).text();
    expect(viaMcp).toContain("configured");
    expect(viaMcp).not.toContain("synthetic-oauth-secret");
    expect(viaMcp).not.toContain("ciphertext");
  });

  it("PKCE、redirect_uri 與 resource 不符都無法換到 token", async () => {
    const { body } = await register();
    const { verifier, challenge } = pkce();
    const fresh = async () =>
      (await authorize(body.client_id!, challenge)).parameters.get("code")!;
    const attempt = async (fields: Record<string, string>) => {
      const response = await form("/onprem/oauth/token", {
        grant_type: "authorization_code",
        client_id: body.client_id!,
        code: await fresh(),
        code_verifier: verifier,
        redirect_uri: REDIRECT,
        ...fields,
      });
      return {
        status: response.status,
        body: (await response.json()) as { error: string },
      };
    };
    expect(await attempt({ code_verifier: "x".repeat(43) })).toMatchObject({
      status: 400,
      body: { error: "invalid_grant" },
    });
    expect(
      await attempt({ redirect_uri: "http://127.0.0.1:53682/other" }),
    ).toMatchObject({
      body: { error: "invalid_grant" },
    });
    expect(
      await attempt({ resource: "https://other.example/mcp" }),
    ).toMatchObject({
      body: { error: "invalid_grant" },
    });
    expect(await attempt({ client_id: "asc_unknown" })).toMatchObject({
      status: 401,
      body: { error: "invalid_client" },
    });
    expect(await attempt({ grant_type: "password" })).toMatchObject({
      body: { error: "unsupported_grant_type" },
    });

    // 授權請求本身：沒有 PKCE 或用 plain 會被導回並帶錯誤；redirect_uri 不符則只顯示錯誤頁。
    const base = {
      response_type: "code",
      client_id: body.client_id!,
      redirect_uri: REDIRECT,
      state: "s",
    };
    const noPkce = await browser.request(
      `/onprem/oauth/authorize?${new URLSearchParams(base)}`,
    );
    expect(
      new URL(noPkce.headers.get("Location")!).searchParams.get("error"),
    ).toBe("invalid_request");
    const plain = await browser.request(
      `/onprem/oauth/authorize?${new URLSearchParams({ ...base, code_challenge: challenge, code_challenge_method: "plain" })}`,
    );
    expect(
      new URL(plain.headers.get("Location")!).searchParams.get("error"),
    ).toBe("invalid_request");
    const wrongRedirect = await browser.request(
      `/onprem/oauth/authorize?${new URLSearchParams({ ...base, redirect_uri: "https://evil.example/cb", code_challenge: challenge, code_challenge_method: "S256" })}`,
    );
    expect(wrongRedirect.status).toBe(400);
    expect(wrongRedirect.headers.get("Location")).toBeNull();
    const wrongResource = await browser.request(
      `/onprem/oauth/authorize?${new URLSearchParams({ ...base, code_challenge: challenge, code_challenge_method: "S256", resource: "https://other.example/mcp" })}`,
    );
    expect(
      new URL(wrongResource.headers.get("Location")!).searchParams.get("error"),
    ).toBe("invalid_target");
  });

  it("授權碼只能用一次；重複使用會連同已發出的 token 一起作廢", async () => {
    const { body } = await register();
    const { verifier, challenge } = pkce();
    const code = (await authorize(body.client_id!, challenge)).parameters.get(
      "code",
    )!;
    const first = (await (
      await exchange(body.client_id!, code, verifier)
    ).json()) as {
      access_token: string;
    };
    expect((await mcp(first.access_token, toolCall("whoami"))).status).toBe(
      200,
    );
    const replay = await exchange(body.client_id!, code, verifier);
    expect(replay.status).toBe(400);
    expect((await mcp(first.access_token, toolCall("whoami"))).status).toBe(
      401,
    );
  });

  it("使用者拒絕時用戶端收到 access_denied，沒有授權碼", async () => {
    const { body } = await register();
    const { parameters } = await authorize(body.client_id!, pkce().challenge, {
      decision: "deny",
    });
    expect(parameters.get("error")).toBe("access_denied");
    expect(parameters.get("code")).toBeNull();
    expect(parameters.get("state")).toBe("st-123");
  });

  it("refresh token 每次使用就換新；舊的再被使用時整個授權作廢", async () => {
    const { clientId, tokens } = await connect();
    const refresh = (
      refreshToken: string,
      extra: Record<string, string> = {},
    ) =>
      form("/onprem/oauth/token", {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: refreshToken,
        ...extra,
      });
    const rotated = await refresh(tokens.refresh_token);
    expect(rotated.status).toBe(200);
    const next = (await rotated.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
    };
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect(next.scope).toBe("read");
    // 舊的 access token 隨著 rotation 失效，新的可用。
    expect((await mcp(tokens.access_token, toolCall("whoami"))).status).toBe(
      401,
    );
    expect((await mcp(next.access_token, toolCall("whoami"))).status).toBe(200);
    // refresh 不能放大 scope。
    const widened = (await (
      await refresh(next.refresh_token, { scope: "read write" })
    ).json()) as {
      scope: string;
      access_token: string;
      refresh_token: string;
    };
    expect(widened.scope).toBe("read");

    // 已經換過的 refresh token 再出現 → 視為外洩。
    expect((await refresh(tokens.refresh_token)).status).toBe(400);
    expect((await mcp(widened.access_token, toolCall("whoami"))).status).toBe(
      401,
    );
    expect((await refresh(widened.refresh_token)).status).toBe(400);
    // 別的用戶端不能使用這把 refresh token。
    const other = await connect();
    const stolen = await form("/onprem/oauth/token", {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: other.tokens.refresh_token,
    });
    expect(stolen.status).toBe(400);
  });

  it("access token 一小時到期；refresh token 30 天到期", async () => {
    const { clientId, tokens } = await connect();
    const { platformSqlite } = started.runtime;
    platformSqlite
      .prepare("UPDATE oauth_tokens SET expires_at = ? WHERE kind = 'access'")
      .run(Date.now() - 1);
    const expired = await mcp(tokens.access_token, toolCall("whoami"));
    expect(expired.status).toBe(401);
    expect(expired.headers.get("WWW-Authenticate")).toContain(
      'error="invalid_token"',
    );
    platformSqlite
      .prepare("UPDATE oauth_tokens SET expires_at = ? WHERE kind = 'refresh'")
      .run(Date.now() - 1);
    const refreshed = await form("/onprem/oauth/token", {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    });
    expect(refreshed.status).toBe(400);
  });

  it("撤銷：用戶端可經 RFC 7009 撤銷，使用者可在帳號頁撤銷", async () => {
    const first = await connect();
    const revoked = await form("/onprem/oauth/revoke", {
      client_id: first.clientId,
      token: first.tokens.refresh_token,
    });
    expect(revoked.status).toBe(200);
    expect(
      (await mcp(first.tokens.access_token, toolCall("whoami"))).status,
    ).toBe(401);
    // 不存在的 token 也回 200，不洩漏是否存在。
    expect(
      (
        await form("/onprem/oauth/revoke", {
          client_id: first.clientId,
          token: "nope",
        })
      ).status,
    ).toBe(200);

    const second = await connect();
    const account = await (await browser.request("/onprem/account")).text();
    expect(account).toContain("測試用 MCP 用戶端");
    const grantId = /name="id" value="([0-9a-f]{64})"/.exec(account)![1]!;
    expect(
      (await browser.form("/onprem/account/grants/revoke", { id: grantId }))
        .status,
    ).toBe(200);
    expect(
      (await mcp(second.tokens.access_token, toolCall("whoami"))).status,
    ).toBe(401);
    // 另一個使用者的請求（沒有 session）不能撤銷別人的授權。
    const third = await connect();
    const anonymous = await form(
      "/onprem/account/grants/revoke",
      { id: "x" },
      { Origin: ORIGIN },
    );
    expect(anonymous.status).toBe(303);
    expect(
      (await mcp(third.tokens.access_token, toolCall("whoami"))).status,
    ).toBe(200);
  });

  it("資料庫內不保存任何可直接使用的 token 或授權碼", async () => {
    const { tokens } = await connect();
    const dump = JSON.stringify([
      started.runtime.platformSqlite
        .prepare("SELECT * FROM oauth_tokens")
        .all(),
      started.runtime.platformSqlite.prepare("SELECT * FROM oauth_codes").all(),
      started.runtime.platformSqlite
        .prepare("SELECT * FROM oauth_grants")
        .all(),
    ]);
    expect(dump).not.toContain(tokens.access_token);
    expect(dump).not.toContain(tokens.refresh_token);
    expect(dump).not.toContain(tokens.access_token.slice(4));
  });

  it("機密型用戶端：註冊時取得 client_secret，換 token 時必須出示", async () => {
    const { body } = await register({
      token_endpoint_auth_method: "client_secret_post",
    });
    expect(body.client_secret).toBeTruthy();
    const { verifier, challenge } = pkce();
    const fields = async () => ({
      grant_type: "authorization_code",
      client_id: body.client_id!,
      code: (await authorize(body.client_id!, challenge)).parameters.get(
        "code",
      )!,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
    });
    expect((await form("/onprem/oauth/token", await fields())).status).toBe(
      401,
    );
    expect(
      (
        await form("/onprem/oauth/token", {
          ...(await fields()),
          client_secret: "wrong",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await form("/onprem/oauth/token", {
          ...(await fields()),
          client_secret: body.client_secret!,
        })
      ).status,
    ).toBe(200);
    const basic = Buffer.from(
      `${body.client_id}:${body.client_secret}`,
    ).toString("base64");
    const { client_id: _omitted, ...withoutId } = await fields();
    expect(
      (
        await form("/onprem/oauth/token", withoutId, {
          Authorization: `Basic ${basic}`,
        })
      ).status,
    ).toBe(200);
  });

  it("動態註冊只接受安全的 redirect URI", async () => {
    expect(
      validateRedirectUri("https://chatgpt.com/connector/oauth/abc"),
    ).toBeTruthy();
    expect(validateRedirectUri("http://localhost:8080/cb")).toBeTruthy();
    expect(
      validateRedirectUri("cursor://anysphere.cursor-mcp/oauth/callback"),
    ).toBeTruthy();
    for (const bad of [
      "http://evil.example/cb",
      "javascript:alert(1)",
      "data:text/html,x",
      "https://ok.example/cb#fragment",
      "not a url",
      "",
    ])
      expect(validateRedirectUri(bad), bad).toBeUndefined();
    const registered = {
      clientId: "c",
      clientName: "n",
      redirectUris: ["http://127.0.0.1:1/cb", "https://app.example/cb"],
      authMethod: "none" as const,
      createdAt: 0,
    };
    // loopback 的 port 可以不同，其餘必須完全相同。
    expect(matchRedirectUri(registered, "http://127.0.0.1:49152/cb")).toBe(
      true,
    );
    expect(matchRedirectUri(registered, "http://127.0.0.1:49152/other")).toBe(
      false,
    );
    expect(matchRedirectUri(registered, "https://app.example/cb?x=1")).toBe(
      false,
    );
    expect(
      matchRedirectUri(registered, "https://app.example.evil.test/cb"),
    ).toBe(false);

    for (const metadata of [
      { redirect_uris: ["http://evil.example/cb"] },
      { redirect_uris: [] },
      { redirect_uris: "https://a.example/cb" },
      { grant_types: ["client_credentials"] },
    ]) {
      const { response } = await register(metadata);
      expect(response.status, JSON.stringify(metadata)).toBe(400);
    }
    const malformed = await client("/onprem/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(malformed.status).toBe(400);
  });

  it("同意頁會跳脫應用程式自行提供的名稱", async () => {
    const { body } = await register({
      client_name: '<script>alert(1)</script>"><img src=x>',
    });
    const { consent } = await authorize(body.client_id!, pkce().challenge);
    const page = await consent.text();
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).toContain("&lt;script&gt;");
  });
});

describe("遠端 MCP 存取", () => {
  const PUBLIC = "https://allset.example.test";

  const remote = (started: Started, pathname: string, init: RequestInit = {}) =>
    started.runtime.handler(
      new Request(new URL(pathname, PUBLIC), {
        ...init,
        headers: {
          Host: "allset.example.test",
          ...(init.headers as Record<string, string>),
        },
      }),
    );

  it("預設關閉：非 loopback 的主機名稱無法使用 MCP 與 OAuth，其餘功能不受影響", async () => {
    const started = await startTestRuntime({ ALLSET_PUBLIC_URL: PUBLIC });
    try {
      expect(started.runtime.config.mcpRemoteEnabled).toBe(false);
      for (const pathname of [
        "/mcp",
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/oauth-authorization-server",
        "/onprem/oauth/register",
        "/onprem/oauth/authorize",
        "/onprem/oauth/token",
      ]) {
        const response = await remote(started, pathname, {
          method: pathname === "/mcp" ? "POST" : "GET",
        });
        expect(response.status, pathname).toBe(403);
        expect(await response.text()).toContain("ALLSET_MCP_REMOTE_ENABLED");
      }
      // 同一個部署，從本機仍可使用。
      const local = await started.runtime.handler(
        new Request(`${ORIGIN}/.well-known/oauth-authorization-server`, {
          headers: { Host: "localhost:8787" },
        }),
      );
      expect(local.status).toBe(200);
      // 網頁登入不受這個開關影響。
      expect((await remote(started, "/onprem/login")).status).toBe(303);
    } finally {
      await started.dispose();
    }
  });

  it("明確啟用後，issuer 與 resource 使用對外網址，token 不能跨主機名稱使用", async () => {
    const started = await startTestRuntime({
      ALLSET_PUBLIC_URL: PUBLIC,
      ALLSET_MCP_REMOTE_ENABLED: "true",
    });
    try {
      const metadata = (await (
        await remote(started, "/.well-known/oauth-authorization-server")
      ).json()) as { issuer: string; token_endpoint: string };
      expect(metadata.issuer).toBe(PUBLIC);
      expect(metadata.token_endpoint).toBe(`${PUBLIC}/onprem/oauth/token`);
      const resource = (await (
        await remote(started, "/.well-known/oauth-protected-resource/mcp")
      ).json()) as { resource: string };
      expect(resource.resource).toBe(`${PUBLIC}/mcp`);

      // 在本機取得的 token 綁定 http://localhost:8787/mcp，不能拿到對外網址使用。
      const token = await setUpAdministrator(started.runtime).then(
        async (browser) => {
          const registered = (await (
            await started.runtime.handler(
              new Request(`${ORIGIN}/onprem/oauth/register`, {
                method: "POST",
                headers: {
                  Host: "localhost:8787",
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({ redirect_uris: [REDIRECT] }),
              }),
            )
          ).json()) as { client_id: string };
          const { verifier, challenge } = pkce();
          const fields = {
            response_type: "code",
            client_id: registered.client_id,
            redirect_uri: REDIRECT,
            code_challenge: challenge,
            code_challenge_method: "S256",
            decision: "approve",
          };
          const decided = await browser.form("/onprem/oauth/authorize", fields);
          const code = new URL(
            decided.headers.get("Location")!,
          ).searchParams.get("code")!;
          const exchanged = await started.runtime.handler(
            new Request(`${ORIGIN}/onprem/oauth/token`, {
              method: "POST",
              headers: {
                Host: "localhost:8787",
                "Content-Type": "application/x-www-form-urlencoded",
              },
              body: new URLSearchParams({
                grant_type: "authorization_code",
                client_id: registered.client_id,
                code,
                code_verifier: verifier,
                redirect_uri: REDIRECT,
              }).toString(),
            }),
          );
          return ((await exchanged.json()) as { access_token: string })
            .access_token;
        },
      );
      const call = (base: string, host: string) =>
        started.runtime.handler(
          new Request(`${base}/mcp`, {
            method: "POST",
            headers: {
              ...MCP_HEADERS,
              Host: host,
              Authorization: `Bearer ${token}`,
            },
            body: toolCall("whoami"),
          }),
        );
      expect((await call(ORIGIN, "localhost:8787")).status).toBe(200);
      expect((await call(PUBLIC, "allset.example.test")).status).toBe(401);
    } finally {
      await started.dispose();
    }
  });

  it("ALLSET_MCP_OAUTH_ENABLED=false 時只剩 API token，OAuth 端點不存在", async () => {
    const started = await startTestRuntime({
      ALLSET_MCP_OAUTH_ENABLED: "false",
    });
    try {
      const local = (pathname: string) =>
        started.runtime.handler(
          new Request(`${ORIGIN}${pathname}`, {
            headers: { Host: "localhost:8787" },
          }),
        );
      expect(
        (await local("/.well-known/oauth-authorization-server")).status,
      ).toBe(404);
      expect((await local("/onprem/oauth/authorize")).status).toBe(404);
    } finally {
      await started.dispose();
    }
  });
});
