// 互通性：以官方 MCP TypeScript SDK 的用戶端（@modelcontextprotocol/client）連線。
//
// oauth.test.ts 的用戶端是我們自己照規範寫的，等於用同一份理解同時寫了兩端；
// 這裡改由 SDK 自己決定要打哪些端點、送哪些參數、如何驗證回應，
// 我們只扮演兩個 SDK 本來就交給應用程式的角色：保存憑證，以及「使用者在瀏覽器按下允許」。
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ORIGIN,
  setUpAdministrator,
  startTestRuntime,
  TestClient,
} from "./helpers/runtime";

type Started = Awaited<ReturnType<typeof startTestRuntime>>;
/** 測試用的憑證儲存；`client` 是交給 SDK 的 OAuthClientProvider。 */
type Provider = {
  client: OAuthClientProvider;
  authorizationUrl?: URL;
  stored: {
    client?: Record<string, unknown>;
    tokens?: { access_token: string; refresh_token?: string; scope?: string };
    verifier?: string;
  };
};

const REDIRECT = "http://127.0.0.1:53682/callback";

/** SDK 要求應用程式提供的憑證儲存；這裡放在記憶體。 */
function memoryProvider(scope?: string): Provider {
  const stored: Provider["stored"] = {};
  const provider: Provider = { stored, client: undefined as never };
  provider.client = {
    get redirectUrl() {
      return REDIRECT;
    },
    get clientMetadata() {
      return {
        client_name: "SDK interop",
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(scope ? { scope } : {}),
      };
    },
    clientInformation: () => stored.client as never,
    saveClientInformation(information) {
      stored.client = information as Record<string, unknown>;
    },
    tokens: () => stored.tokens as never,
    saveTokens(tokens) {
      stored.tokens = tokens as Provider["stored"]["tokens"];
    },
    redirectToAuthorization(url) {
      provider.authorizationUrl = url;
    },
    saveCodeVerifier(verifier) {
      stored.verifier = verifier;
    },
    codeVerifier: () => stored.verifier!,
    // 伺服器回 invalid_grant（例如授權已被撤銷）時，SDK 以這個方法丟棄失效的憑證。
    invalidateCredentials(scope) {
      if (scope === "all" || scope === "tokens") stored.tokens = undefined;
      if (scope === "all" || scope === "client") stored.client = undefined;
      if (scope === "all" || scope === "verifier") stored.verifier = undefined;
    },
  };
  return provider;
}

describe("MCP OAuth：官方 SDK 用戶端互通", () => {
  let started: Started;
  let browser: TestClient;
  const requests: string[] = [];

  beforeEach(async () => {
    requests.length = 0;
    started = await startTestRuntime();
    browser = await setUpAdministrator(started.runtime);
  });
  afterEach(() => started.dispose());

  /** SDK 的網路層：直接交給伺服器的 handler，不帶任何 Cookie。 */
  const sdkFetch = async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    headers.set("Host", url.host);
    requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
    return started.runtime.handler(new Request(url, { ...init, headers }));
  };

  const transportFor = (provider: Provider) =>
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      authProvider: provider.client,
      fetch: sdkFetch,
    });

  /** 使用者在瀏覽器開啟 SDK 產生的授權網址並按下允許。 */
  const approveInBrowser = async (url: URL, tick: string[] = []) => {
    const consent = await browser.request(url.pathname + url.search);
    expect(consent.status).toBe(200);
    const fields: Record<string, string | string[]> = Object.fromEntries(
      url.searchParams,
    );
    fields.decision = "approve";
    if (tick.length > 0) fields.grant_scope = tick;
    const decided = await browser.form("/onprem/oauth/authorize", fields);
    expect(decided.status).toBe(303);
    return new URL(decided.headers.get("Location")!).searchParams;
  };

  /** 第一次連線 → 授權 → 以新的 transport 重新連線。 */
  const connect = async (provider: Provider, tick: string[] = []) => {
    const first = new Client({ name: "sdk-interop", version: "1.0.0" });
    const firstTransport = transportFor(provider);
    await expect(first.connect(firstTransport)).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    expect(provider.authorizationUrl).toBeDefined();
    const callback = await approveInBrowser(provider.authorizationUrl!, tick);
    await firstTransport.finishAuth(callback);

    const client = new Client({ name: "sdk-interop", version: "1.0.0" });
    const transport = transportFor(provider);
    await client.connect(transport);
    return Object.assign(client, { oauthTransport: transport });
  };

  it("SDK 能自行探索、註冊、以 PKCE 取得 token 並呼叫工具", async () => {
    const provider = memoryProvider();
    const client = await connect(provider);

    // SDK 送出的授權請求符合伺服器的要求。
    const authorization = provider.authorizationUrl!;
    expect(authorization.origin + authorization.pathname).toBe(
      `${ORIGIN}/onprem/oauth/authorize`,
    );
    expect(authorization.searchParams.get("code_challenge_method")).toBe(
      "S256",
    );
    expect(authorization.searchParams.get("resource")).toBe(`${ORIGIN}/mcp`);

    // SDK 走過的端點：全部由伺服器的 metadata 指引，沒有任何一個是測試寫死的。
    expect(requests).toEqual(
      expect.arrayContaining([
        "POST /mcp",
        "GET /.well-known/oauth-protected-resource/mcp",
        "GET /.well-known/oauth-authorization-server",
        "POST /onprem/oauth/register",
        "POST /onprem/oauth/token",
      ]),
    );

    expect(provider.stored.client?.client_id).toMatch(/^asc_/);
    expect(provider.stored.tokens?.access_token).toMatch(/^aso_/);
    expect(provider.stored.tokens?.refresh_token).toMatch(/^asr_/);
    expect(provider.stored.tokens?.scope).toBe("read");

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("whoami");
    const whoami = await client.callTool({ name: "whoami", arguments: {} });
    expect(whoami.isError).not.toBe(true);
    await client.close();
  });

  it("預設唯讀；寫入時伺服器回 insufficient_scope，SDK 發起權限升級，使用者勾選後才可以", async () => {
    const write = {
      name: "call_api",
      arguments: {
        method: "POST",
        path: "/manual-assets",
        body: {
          name: "t",
          category: "other",
          currency: "TWD",
          value: 1,
          date: "2026-12-01",
        },
      },
    };

    const provider = memoryProvider();
    const client = await connect(provider);
    // 第一次授權：SDK 依 401 的提示只要求 read。
    expect(provider.authorizationUrl!.searchParams.get("scope")).toBe("read");
    expect(provider.stored.tokens?.scope).toBe("read");

    // 寫入被拒絕：SDK 收到 403 insufficient_scope，帶著更大的 scope 重新要求授權。
    provider.authorizationUrl = undefined;
    await expect(client.callTool(write)).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    const stepUp = provider.authorizationUrl as URL | undefined;
    expect(stepUp?.searchParams.get("scope")?.split(" ").sort()).toEqual([
      "read",
      "write",
    ]);

    // 使用者沒有勾選「寫入」就按允許：仍然只有 read。
    await client.oauthTransport.finishAuth(await approveInBrowser(stepUp!));
    expect(provider.stored.tokens?.scope).toBe("read");
    provider.authorizationUrl = undefined;
    await expect(client.callTool(write)).rejects.toBeInstanceOf(
      UnauthorizedError,
    );

    // 使用者勾選後才真的可以寫入。
    await client.oauthTransport.finishAuth(
      await approveInBrowser(provider.authorizationUrl!, ["write"]),
    );
    expect(provider.stored.tokens?.scope?.split(" ").sort()).toEqual([
      "read",
      "write",
    ]);
    expect((await client.callTool(write)).isError).not.toBe(true);
    // 讀取不受影響。
    expect(
      (await client.callTool({ name: "whoami", arguments: {} })).isError,
    ).not.toBe(true);
    await client.close();
  });

  it("access token 到期後 SDK 自動以 refresh token 換新，不需要使用者介入", async () => {
    const provider = memoryProvider();
    const client = await connect(provider);
    const before = { ...provider.stored.tokens! };

    started.runtime.platformSqlite
      .prepare("UPDATE oauth_tokens SET expires_at = ? WHERE kind = 'access'")
      .run(Date.now() - 1000);
    provider.authorizationUrl = undefined;
    requests.length = 0;

    const whoami = await client.callTool({ name: "whoami", arguments: {} });
    expect(whoami.isError).not.toBe(true);
    expect(requests).toContain("POST /onprem/oauth/token");
    // 沒有再次要求使用者授權。
    expect(provider.authorizationUrl).toBeUndefined();
    expect(provider.stored.tokens!.access_token).not.toBe(before.access_token);
    // refresh token 已換新，SDK 也存下了新的那一個。
    expect(provider.stored.tokens!.refresh_token).not.toBe(
      before.refresh_token,
    );
    await client.close();
  });

  it("使用者在帳號頁撤銷後，SDK 回到需要重新授權的狀態", async () => {
    const provider = memoryProvider();
    const client = await connect(provider);

    const grant = started.runtime.platformSqlite
      .prepare("SELECT id FROM oauth_grants")
      .get() as { id: string | number };
    const revoked = await browser.form("/onprem/account/grants/revoke", {
      id: String(grant.id),
    });
    expect(revoked.status).toBe(200);

    provider.authorizationUrl = undefined;
    await expect(
      client.callTool({ name: "whoami", arguments: {} }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    // SDK 嘗試 refresh 失敗後，重新開始授權流程。
    expect(provider.authorizationUrl).toBeDefined();
    await client.close().catch(() => undefined);
  });
});
