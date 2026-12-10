// 安全審查後補上的修正，各自的回歸測試。
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { browserEnvironment } from "../src/browser/binding";
import { loadConfig } from "../src/config";
import { safeNextPath } from "../src/http/host";
import { parseDefaultGateway } from "../src/platform/local-peers";
import { captchaConnectorsWithoutRecognition } from "../src/runtime";
import { base32Decode, currentStep, totpCode } from "../src/auth/two-factor";
import {
  ADMIN,
  ORIGIN,
  setUpAdministrator,
  startTestRuntime,
  TestClient,
} from "./helpers/runtime";

type Started = Awaited<ReturnType<typeof startTestRuntime>>;

describe("登入後的重導向只能留在本站", () => {
  it("拒絕所有會被瀏覽器解讀成外部網址的寫法", () => {
    for (const hostile of [
      "/\t/evil.example",
      "/\n/evil.example",
      "/\r/evil.example",
      "//evil.example",
      "/\\evil.example",
      "/\\/evil.example",
      "\\\\evil.example",
      "https://evil.example",
      "/\u0000/evil.example",
      "javascript:alert(1)",
      "",
      null,
    ])
      expect(safeNextPath(hostile), JSON.stringify(hostile)).toBe("/");
    expect(safeNextPath("/#/assets")).toBe("/#/assets");
    expect(safeNextPath("/onprem/account?x=1")).toBe("/onprem/account?x=1");
    // 編碼過的字元留在路徑裡，不會變成主機名稱。
    expect(safeNextPath("/%09/evil.example")).toBe("/%09/evil.example");
    expect(safeNextPath("/a/../../evil.example")).toBe("/evil.example");
  });

  it("登入表單帶著 ?next=/%09/evil.example 時導回首頁", async () => {
    const started = await startTestRuntime();
    try {
      await setUpAdministrator(started.runtime);
      const client = new TestClient(started.runtime.handler);
      const page = await client.request("/onprem/login?next=/%09/evil.example");
      expect(await page.text()).toContain('name="next" value="/"');
      const response = await client.form("/onprem/login", {
        ...ADMIN,
        next: "/\t/evil.example",
      });
      expect(response.status).toBe(303);
      expect(response.headers.get("Location")).toBe("/");
    } finally {
      await started.dispose();
    }
  });
});

describe("遠端 MCP 關閉時不能靠偽造 Host 繞過", () => {
  let started: Started;
  afterEach(() => started.dispose());

  const mcp = (
    remoteAddress: string | undefined,
    headers: Record<string, string> = {},
    pathname = "/mcp",
  ) =>
    started.runtime.handler(
      new Request(`${ORIGIN}${pathname}`, {
        method: pathname === "/mcp" ? "POST" : "GET",
        headers: { Host: "localhost:8787", ...headers },
      }),
      { remoteAddress },
    );

  it("Host 是 localhost 但連線不是來自本機、或經過代理，一律拒絕", async () => {
    started = await startTestRuntime();
    await setUpAdministrator(started.runtime);
    // 本機：通過閘門，接著才是一般的驗證（401）。
    expect((await mcp("127.0.0.1")).status).toBe(401);
    expect((await mcp("::1")).status).toBe(401);
    expect((await mcp("::ffff:127.0.0.1")).status).toBe(401);

    for (const peer of ["192.168.1.50", "203.0.113.9", "172.18.0.1", undefined])
      expect((await mcp(peer)).status, String(peer)).toBe(403);
    for (const header of [
      "X-Forwarded-For",
      "X-Forwarded-Host",
      "X-Real-IP",
      "Forwarded",
      "Via",
    ])
      expect(
        (await mcp("127.0.0.1", { [header]: "198.51.100.7" })).status,
        header,
      ).toBe(403);
    // 授權端點同樣受限。
    expect(
      (await mcp("203.0.113.9", {}, "/.well-known/oauth-authorization-server"))
        .status,
    ).toBe(403);
    // 網頁介面不受這個閘門影響。
    const login = await started.runtime.handler(
      new Request(`${ORIGIN}/onprem/login`, {
        headers: { Host: "localhost:8787" },
      }),
      { remoteAddress: "203.0.113.9" },
    );
    expect(login.status).toBe(200);
  });

  it("容器的預設閘道（或明確列出的位址）視為本機；明確啟用遠端後不再檢查", async () => {
    started = await startTestRuntime({ ALLSET_MCP_LOCAL_PEERS: "172.18.0.1" });
    await setUpAdministrator(started.runtime);
    expect((await mcp("172.18.0.1")).status).toBe(401);
    expect((await mcp("172.18.0.2")).status).toBe(403);
    await started.dispose();

    started = await startTestRuntime({ ALLSET_MCP_REMOTE_ENABLED: "true" });
    await setUpAdministrator(started.runtime);
    expect((await mcp("203.0.113.9")).status).toBe(401);
  });

  it("從 /proc/net/route 讀出預設閘道", () => {
    const table = [
      "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
      "eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
      "eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0",
    ].join("\n");
    expect(parseDefaultGateway(table)).toBe("172.18.0.1");
    expect(parseDefaultGateway("Iface\tDestination\n")).toBeUndefined();
  });
});

describe("憑證變更後，先前發出的長期憑證不再有效", () => {
  let started: Started;
  let browser: TestClient;
  beforeEach(async () => {
    started = await startTestRuntime();
    browser = await setUpAdministrator(started.runtime);
  });
  afterEach(() => started.dispose());

  const user = () => started.runtime.auth.findUser(ADMIN.username)!;
  const summary = (token: string) =>
    started.runtime.handler(
      new Request(`${ORIGIN}/api/summary`, {
        headers: { Host: "localhost:8787", Authorization: `Bearer ${token}` },
      }),
    );
  const grantCount = () =>
    (
      started.runtime.platformSqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM oauth_grants WHERE revoked_at IS NULL",
        )
        .get() as { n: number }
    ).n;
  /** 直接在儲存層走完授權碼交換，建立一筆有效的 OAuth 授權。 */
  const grant = () => {
    const { oauthStore } = started.runtime;
    const redirectUri = "http://127.0.0.1:1/cb";
    const verifier = randomBytes(32).toString("base64url");
    const { client } = oauthStore.registerClient({
      clientName: "c",
      redirectUris: [redirectUri],
      authMethod: "none",
    });
    const code = oauthStore.createAuthorizationCode({
      clientId: client.clientId,
      userId: user().id,
      redirectUri,
      scopes: ["read"],
      resource: `${ORIGIN}/mcp`,
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const tokens = oauthStore.redeemAuthorizationCode({
      code,
      clientId: client.clientId,
      redirectUri,
      codeVerifier: verifier,
      resource: `${ORIGIN}/mcp`,
    });
    expect(tokens).toBeTruthy();
  };

  const changePassword = (extra: Record<string, string> = {}) =>
    browser.form("/onprem/account/password", {
      current: ADMIN.password,
      password: "another-correct-horse",
      confirm: "another-correct-horse",
      ...extra,
    });

  it("改密碼預設撤銷全部 API 權杖與 OAuth 授權", async () => {
    const token = started.runtime.auth.createApiToken(
      user().id,
      "t",
      [],
      null,
    ).token;
    grant();
    expect((await summary(token)).status).toBe(200);
    expect(grantCount()).toBe(1);
    expect((await changePassword()).status).toBe(303);
    expect((await summary(token)).status).toBe(401);
    expect(grantCount()).toBe(0);
    expect(
      started.runtime.auth
        .listApiTokens(user().id)
        .filter((entry) => entry.revokedAt === null),
    ).toHaveLength(0);
  });

  it("勾選保留時權杖繼續有效", async () => {
    const token = started.runtime.auth.createApiToken(
      user().id,
      "t",
      [],
      null,
    ).token;
    expect((await changePassword({ keep_credentials: "on" })).status).toBe(303);
    expect((await summary(token)).status).toBe(200);
  });

  it("建立權杖要重新輸入密碼；可寫入的權杖不能永不過期", async () => {
    const create = (fields: Record<string, string | string[]>) =>
      browser.form("/onprem/account/tokens", { name: "x", ...fields });
    expect((await create({})).status).toBe(403);
    expect(
      (await create({ current_password: "wrong-password-xx" })).status,
    ).toBe(403);
    for (const scope of ["write", "sync"])
      expect(
        (
          await create({
            current_password: ADMIN.password,
            scope,
            expires: "0",
          })
        ).status,
        scope,
      ).toBe(400);
    const readOnlyForever = await create({
      current_password: ADMIN.password,
      expires: "0",
    });
    expect(readOnlyForever.status).toBe(200);
    expect(await readOnlyForever.text()).toMatch(/ast_[A-Za-z0-9_-]+/);
    const writer = await create({
      current_password: ADMIN.password,
      scope: "write",
      expires: "30",
    });
    expect(writer.status).toBe(200);
    const stored = started.runtime.auth
      .listApiTokens(user().id)
      .find((entry) => entry.scopes.includes("write"));
    expect(stored?.expiresAt ?? 0).toBeGreaterThan(Date.now());
  });

  it("啟用雙重驗證會登出其他瀏覽器並撤銷權杖；之後建立權杖也要驗證碼", async () => {
    const other = new TestClient(started.runtime.handler);
    await other.form("/onprem/login", { ...ADMIN, next: "/" });
    expect((await other.request("/api/summary")).status).toBe(200);
    const token = started.runtime.auth.createApiToken(
      user().id,
      "t",
      [],
      null,
    ).token;
    grant();
    expect(grantCount()).toBe(1);

    const begun = await browser.form("/onprem/account/2fa/begin", {
      password: ADMIN.password,
    });
    const secret = /<code class="token">([A-Z2-7 ]+)<\/code>/
      .exec(await begun.text())![1]!
      .replace(/ /g, "");
    const code = (offset = 0) =>
      totpCode(base32Decode(secret), currentStep(Date.now()) + offset);
    const confirmed = await browser.form("/onprem/account/2fa/confirm", {
      code: code(),
    });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.text()).toContain("其他瀏覽器已登出");

    // 目前這個瀏覽器保留，另一個被登出，權杖失效。
    expect((await browser.request("/api/summary")).status).toBe(200);
    expect((await other.request("/api/summary")).status).toBe(401);
    expect((await summary(token)).status).toBe(401);
    expect(grantCount()).toBe(0);

    // 啟用後建立權杖：只有密碼不夠。
    const withoutCode = await browser.form("/onprem/account/tokens", {
      name: "x",
      current_password: ADMIN.password,
    });
    expect(withoutCode.status).toBe(403);
    const withCode = await browser.form("/onprem/account/tokens", {
      name: "x",
      current_password: ADMIN.password,
      code: code(1),
    });
    expect(withCode.status).toBe(200);
  });
});

describe("瀏覽器行程的環境變數", () => {
  it("不含伺服器的機密，時區是使用者的時區", () => {
    const environment = browserEnvironment(
      {
        PATH: "/usr/bin",
        HOME: "/home/node",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        TZ: "UTC",
        CONFIG_ENCRYPTION_KEY: "secret-key",
        GENERATED_CONFIG_ENCRYPTION_KEY: "secret-key",
        AI_API_KEY: "sk-secret",
        ALLSET_DATA_DIR: "/data",
        ALLSET_SECRETS_DIR: "/secrets",
        VAPID_PRIVATE_KEY: "x",
        HTTP_PROXY: "http://user:pass@proxy",
        NODE_OPTIONS: "--inspect",
      },
      "Asia/Taipei",
    );
    expect(environment).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/node",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TZ: "Asia/Taipei",
    });
  });
});

describe("需要驗證碼的來源在沒有 AI 時的提示", () => {
  it("列出已設定、需要驗證碼、而且沒有辨識可用的來源", async () => {
    const started = await startTestRuntime();
    try {
      const { appSqlite } = started.runtime;
      const insert = appSqlite.prepare(
        "INSERT INTO connector_settings (id, connector_id, encrypted_config, created_at, updated_at) VALUES (?, ?, 'x', 't', 't')",
      );
      insert.run("1", "einvoice");
      const disabled = loadConfig(started.environment);
      const before = captchaConnectorsWithoutRecognition(appSqlite, disabled);
      // 找一個目錄中確實需要驗證碼的來源。
      const { connectorList } = await import("../../shared/connector-catalog");
      const captcha = connectorList.find((connector) =>
        connector.connectionMode.includes("captcha"),
      )!;
      insert.run("2", captcha.id);
      expect(captchaConnectorsWithoutRecognition(appSqlite, disabled)).toEqual([
        ...before,
        captcha.id,
      ]);
      const withAi = loadConfig({
        ...started.environment,
        AI_PROVIDER: "ollama",
      });
      expect(captchaConnectorsWithoutRecognition(appSqlite, withAi)).toEqual(
        [],
      );
    } finally {
      await started.dispose();
    }
  });
});
