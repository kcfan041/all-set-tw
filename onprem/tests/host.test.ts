// 主機層的身分驗證與存取控制（取代 Cloudflare Access 之後的安全回歸測試）。
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { safeNextPath } from "../src/http/host";
import {
  ADMIN,
  ORIGIN,
  setUpAdministrator,
  startTestRuntime,
  TestClient,
} from "./helpers/runtime";

type Started = Awaited<ReturnType<typeof startTestRuntime>>;

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  Host: "localhost:8787",
};

function mcpCall(name: string, args: Record<string, unknown> = {}) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

async function mcpResult(response: Response) {
  const text = await response.text();
  const line = text.split("\n").find((entry) => entry.startsWith("data: "));
  return JSON.parse(line ? line.slice(6) : text) as {
    result?: { isError?: boolean; content: { text: string }[] };
  };
}

describe("首次設定與登入", () => {
  let started: Started;
  beforeEach(async () => {
    started = await startTestRuntime();
  });
  afterEach(() => started.dispose());

  it("不需要任何 Cloudflare 設定即可啟動，並自動產生金鑰到 secrets 目錄", () => {
    const { environment, runtime, root } = started;
    expect(
      Object.keys(environment).some((key) =>
        /CLOUDFLARE|TEAM_DOMAIN|POLICY_AUD/.test(key),
      ),
    ).toBe(false);
    expect(runtime.encryptionKeySource).toBe("generated");
    expect(
      existsSync(path.join(root, "secrets", "config-encryption-key")),
    ).toBe(true);
    // 金鑰不在資料庫所在的目錄。
    expect(existsSync(path.join(root, "data", "config-encryption-key"))).toBe(
      false,
    );
  });

  it("尚未建立管理員時，所有內容都被擋下並導向設定頁", async () => {
    const client = new TestClient(started.runtime.handler);
    const page = await client.request("/", {
      headers: { Accept: "text/html" },
    });
    expect(page.status).toBe(303);
    expect(page.headers.get("Location")).toBe("/onprem/setup");
    expect((await client.request("/api/summary")).status).toBe(503);
    expect((await client.request("/site.webmanifest")).status).toBe(303);
  });

  it("設定權杖錯誤、缺少同源 Origin 或密碼太短都無法建立管理員", async () => {
    const { runtime } = started;
    const token = runtime.issueSetupTokenIfNeeded()!;
    const client = new TestClient(runtime.handler);
    const fields = {
      username: "admin",
      password: ADMIN.password,
      confirm: ADMIN.password,
    };

    expect(
      (await client.form("/onprem/setup", { ...fields, token: "wrong" }))
        .status,
    ).toBe(403);
    const crossSite = await client.request("/onprem/setup", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://evil.example",
      },
      body: new URLSearchParams({ ...fields, token }).toString(),
    });
    expect(crossSite.status).toBe(403);
    expect(
      (
        await client.form("/onprem/setup", {
          token,
          username: "admin",
          password: "short",
          confirm: "short",
        })
      ).status,
    ).toBe(400);
    expect(runtime.auth.hasUsers()).toBe(false);

    expect(
      (await client.form("/onprem/setup", { ...fields, token })).status,
    ).toBe(303);
    expect(runtime.auth.hasUsers()).toBe(true);
    // 權杖用過即失效，設定頁也不再開放。
    expect(existsSync(path.join(started.root, "secrets", "setup-token"))).toBe(
      false,
    );
    const again = await new TestClient(runtime.handler).form("/onprem/setup", {
      ...fields,
      token,
      username: "second",
    });
    expect(again.status).toBe(303);
    expect(again.headers.get("Location")).toBe("/onprem/login");
    expect(runtime.auth.listUsers()).toHaveLength(1);
  });

  it("登入成功取得 HttpOnly session cookie；密碼錯誤 5 次後鎖定", async () => {
    const { runtime } = started;
    await setUpAdministrator(runtime);

    const client = new TestClient(runtime.handler);
    const ok = await client.form("/onprem/login", {
      ...ADMIN,
      next: "/#/activity",
    });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("Location")).toBe("/#/activity");
    expect(ok.headers.get("Set-Cookie")).toMatch(
      /^allset_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax/,
    );
    expect((await client.request("/api/summary")).status).toBe(200);

    const attacker = new TestClient(runtime.handler);
    for (let attempt = 0; attempt < 5; attempt += 1)
      expect(
        (
          await attacker.form("/onprem/login", {
            username: "admin",
            password: "wrong-password!",
          })
        ).status,
      ).toBe(401);
    // 鎖定期間即使密碼正確也拒絕。
    expect((await attacker.form("/onprem/login", { ...ADMIN })).status).toBe(
      429,
    );
  });

  it("登出後 session 立即失效", async () => {
    const client = await setUpAdministrator(started.runtime);
    expect((await client.request("/api/summary")).status).toBe(200);
    expect(
      (await client.request("/onprem/logout", { method: "POST" })).status,
    ).toBe(303);
    expect((await client.request("/api/summary")).status).toBe(401);
  });

  it("變更密碼會登出其他瀏覽器", async () => {
    const { runtime } = started;
    const first = await setUpAdministrator(runtime);
    const second = new TestClient(runtime.handler);
    await second.form("/onprem/login", { ...ADMIN });
    const changed = await first.form("/onprem/account/password", {
      current: ADMIN.password,
      password: "a-brand-new-passphrase",
      confirm: "a-brand-new-passphrase",
    });
    expect(changed.status).toBe(303);
    expect((await first.request("/api/summary")).status).toBe(200);
    expect((await second.request("/api/summary")).status).toBe(401);
  });

  it("登入後的導向只接受站內路徑", () => {
    expect(safeNextPath("/#/assets")).toBe("/#/assets");
    expect(safeNextPath("//evil.example")).toBe("/");
    expect(safeNextPath("https://evil.example")).toBe("/");
    expect(safeNextPath("/\\evil.example")).toBe("/");
    expect(safeNextPath(null)).toBe("/");
  });
});

describe("存取控制", () => {
  let started: Started;
  let client: TestClient;
  beforeEach(async () => {
    started = await startTestRuntime();
    client = await setUpAdministrator(started.runtime);
  });
  afterEach(() => started.dispose());

  const anonymous = (pathname: string, init: RequestInit = {}) =>
    started.runtime.handler(
      new Request(new URL(pathname, ORIGIN), {
        ...init,
        headers: {
          Host: "localhost:8787",
          ...(init.headers as Record<string, string>),
        },
      }),
    );

  it("未登入無法存取任何 API、MCP 或前端檔案", async () => {
    for (const pathname of [
      "/api/summary",
      "/api/bank/accounts",
      "/api/connectors/esun/config",
      "/api/runtime",
    ]) {
      const response = await anonymous(pathname);
      expect(response.status, pathname).toBe(401);
      expect(await response.json()).toMatchObject({
        success: false,
        error: { code: "UNAUTHORIZED" },
      });
    }
    expect(
      (
        await anonymous("/mcp", {
          method: "POST",
          headers: MCP_HEADERS,
          body: mcpCall("list_accounts"),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await anonymous("/api/connectors/esun/sync", {
          method: "POST",
          headers: { Origin: ORIGIN },
        })
      ).status,
    ).toBe(401);
    const page = await anonymous("/", { headers: { Accept: "text/html" } });
    expect(page.status).toBe(303);
    expect(page.headers.get("Location")).toBe("/onprem/login?next=%2F");
    // 不含資料的 PWA manifest 例外。
    expect((await anonymous("/site.webmanifest")).status).toBe(200);
  });

  it("用戶端無法偽造主機層的內部憑證", async () => {
    for (const forged of [
      "onprem.v1.e30.AAAA",
      "anything",
      "onprem.v1.eyJ1c2VybmFtZSI6ImFkbWluIiwia2luZCI6InNlc3Npb24iLCJzY29wZXMiOlsicmVhZCIsIndyaXRlIl0sImV4cCI6OTk5OTk5OTk5OTk5OX0.c2ln",
    ]) {
      const response = await anonymous("/api/summary", {
        headers: { "Cf-Access-Jwt-Assertion": forged },
      });
      expect(response.status).toBe(401);
    }
    // 即使直接呼叫上游 Worker（繞過主機層），沒有有效憑證也會被上游的 accessMiddleware 拒絕。
    const { default: worker } = await import("../../apps/worker/src/index");
    const direct = await worker.fetch(
      new Request(`${ORIGIN}/api/summary`, {
        headers: { "Cf-Access-Jwt-Assertion": "onprem.v1.e30.AAAA" },
      }),
      started.runtime.env,
      {
        waitUntil() {},
        passThroughOnException() {},
      } as unknown as ExecutionContext,
    );
    expect(direct.status).toBe(401);
  });

  it("以 Cookie 驗證的寫入請求必須同源（CSRF）", async () => {
    const body = {
      name: "車",
      category: "vehicle",
      currency: "TWD",
      value: 1,
      date: "2026-12-01",
    };
    const crossSite = await client.request("/api/manual-assets", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify(body),
    });
    expect(crossSite.status).toBe(403);
    const noOrigin = await client.request("/api/manual-assets", {
      method: "POST",
      sameOrigin: false,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(noOrigin.status).toBe(403);
    expect((await client.json("/api/manual-assets", "POST", body)).status).toBe(
      200,
    );
    const assets = (await (
      await client.request("/api/manual-assets")
    ).json()) as unknown[];
    expect(assets).toHaveLength(1);
  });

  it("只回應允許的 Host（DNS rebinding 防護）", async () => {
    const response = await started.runtime.handler(
      new Request("http://attacker.example:8787/api/summary", {
        headers: { Host: "attacker.example:8787" },
      }),
    );
    expect(response.status).toBe(421);
  });

  it("回應帶有安全標頭，API 不可被快取", async () => {
    const response = await client.request("/api/summary");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const login = await anonymous("/onprem/login");
    expect(login.headers.get("Content-Security-Policy")).toContain(
      "default-src 'none'",
    );
  });

  it("API token 預設唯讀；sync 與 write 需要明確授權", async () => {
    const { auth } = started.runtime;
    const user = auth.listUsers()[0]!;
    const readOnly = auth.createApiToken(user.id, "ro", [], null).token;
    const syncOnly = auth.createApiToken(user.id, "sync", ["sync"], null).token;
    const writer = auth.createApiToken(user.id, "rw", ["write"], null).token;
    const call = (
      token: string,
      pathname: string,
      method = "GET",
      body?: unknown,
    ) =>
      anonymous(pathname, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const asset = {
      name: "t",
      category: "other",
      currency: "TWD",
      value: 1,
      date: "2026-12-01",
    };

    expect((await call(readOnly, "/api/summary")).status).toBe(200);
    expect(
      (await call(readOnly, "/api/manual-assets", "POST", asset)).status,
    ).toBe(403);
    expect(
      (await call(readOnly, "/api/connectors/esun/sync", "POST")).status,
    ).toBe(403);

    expect(
      (await call(syncOnly, "/api/manual-assets", "POST", asset)).status,
    ).toBe(403);
    // sync token 可以到達同步端點（esun 尚未設定，所以由上游回應非 401/403）。
    expect([401, 403]).not.toContain(
      (await call(syncOnly, "/api/connectors/esun/sync", "POST")).status,
    );

    expect(
      (await call(writer, "/api/manual-assets", "POST", asset)).status,
    ).toBe(200);

    expect((await call("ast_not-a-real-token", "/api/summary")).status).toBe(
      401,
    );
    auth.revokeApiToken(
      auth.listApiTokens(user.id).find((token) => token.name === "rw")!.id,
    );
    expect((await call(writer, "/api/summary")).status).toBe(401);
  });

  it("過期的 API token 無效", async () => {
    const { auth } = started.runtime;
    const expired = auth.createApiToken(
      auth.listUsers()[0]!.id,
      "old",
      [],
      Date.now() - 1_000,
    ).token;
    expect(
      (
        await anonymous("/api/summary", {
          headers: { Authorization: `Bearer ${expired}` },
        })
      ).status,
    ).toBe(401);
  });

  it("MCP：授權後可查詢；唯讀 token 無法透過 MCP 工具寫入或觸發同步", async () => {
    const { auth } = started.runtime;
    const user = auth.listUsers()[0]!;
    const readOnly = auth.createApiToken(user.id, "ro", [], null).token;
    const writer = auth.createApiToken(user.id, "rw", ["write"], null).token;
    const mcp = (token: string, body: string) =>
      anonymous("/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` },
        body,
      });

    const overview = await mcpResult(
      await mcp(readOnly, mcpCall("get_financial_overview")),
    );
    expect(overview.result?.isError).toBeFalsy();
    expect(JSON.parse(overview.result!.content[0]!.text)).toMatchObject({
      currency: "TWD",
      netWorth: 0,
    });

    const who = await mcpResult(await mcp(readOnly, mcpCall("whoami")));
    expect(who.result!.content[0]!.text).toContain(ADMIN.username);

    const asset = {
      name: "t",
      category: "other",
      currency: "TWD",
      value: 1,
      date: "2026-12-01",
    };
    const write = mcpCall("call_api", {
      method: "POST",
      path: "/manual-assets",
      body: asset,
    });
    const denied = await mcpResult(await mcp(readOnly, write));
    expect(denied.result?.isError).toBe(true);
    expect(JSON.parse(denied.result!.content[0]!.text)).toMatchObject({
      status: 401,
    });

    const sync = await mcpResult(
      await mcp(readOnly, mcpCall("sync_sources", { connectorIds: ["esun"] })),
    );
    expect(sync.result!.content[0]!.text).toContain("UNAUTHORIZED");

    const allowed = await mcpResult(await mcp(writer, write));
    expect(allowed.result?.isError).toBe(false);
    const assets = (await (
      await client.request("/api/manual-assets")
    ).json()) as unknown[];
    expect(assets).toHaveLength(1);
  });

  it("MCP 工具與 API 都不會回傳已儲存的憑證或加密設定", async () => {
    const saved = await client.json("/api/connectors/max/settings", "PUT", {
      config: {
        accessKey: "plain-access-key-0123456789",
        secretKey: "plain-api-secret-0123456789",
      },
    });
    expect(saved.status).toBe(200);
    expect(await saved.text()).not.toContain("plain-api-secret-0123456789");

    const { auth, appSqlite } = started.runtime;
    const user = auth.listUsers()[0]!;
    const reader = auth.createApiToken(user.id, "ro", [], null).token;
    const headers = { Authorization: `Bearer ${reader}` };
    for (const pathname of [
      "/api/connectors/max/settings",
      "/api/connectors/max/data-summary",
      "/api/summary",
    ]) {
      const response = await anonymous(pathname, { headers });
      expect(response.status, pathname).toBe(200);
      const text = await response.text();
      expect(text).not.toContain("plain-api-secret-0123456789");
      expect(text).not.toContain("ciphertext");
    }
    const viaMcp = await anonymous("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, ...headers },
      body: mcpCall("query_api", { path: "/connectors/max/settings" }),
    });
    const mcpText = await viaMcp.text();
    expect(mcpText).not.toContain("plain-api-secret-0123456789");
    expect(mcpText).not.toContain("ciphertext");

    // 資料庫內只存在密文。
    const rows = appSqlite
      .prepare("SELECT encrypted_config FROM connector_settings")
      .all() as { encrypted_config: string }[];
    expect(rows).toHaveLength(1);
    for (const row of rows) {
      expect(row.encrypted_config).toContain('"alg":"AES-GCM"');
      expect(row.encrypted_config).not.toContain("plain-api-secret-0123456789");
    }
  });
});

describe("部署選項", () => {
  it("ALLSET_MCP_ENABLED=false 時 /mcp 不存在", async () => {
    const started = await startTestRuntime({ ALLSET_MCP_ENABLED: "false" });
    try {
      const client = await setUpAdministrator(started.runtime);
      expect(
        (
          await client.request("/mcp", {
            method: "POST",
            headers: MCP_HEADERS,
            body: mcpCall("whoami"),
          })
        ).status,
      ).toBe(404);
    } finally {
      await started.dispose();
    }
  });

  it("設定 ALLSET_PUBLIC_URL 為 https 時使用 __Host- 前綴的 Secure cookie 並送出 HSTS", async () => {
    const started = await startTestRuntime({
      ALLSET_PUBLIC_URL: "https://allset.example.test",
    });
    try {
      const token = started.runtime.issueSetupTokenIfNeeded()!;
      const client = new TestClient(
        started.runtime.handler,
        "https://allset.example.test",
      );
      const response = await client.form("/onprem/setup", {
        token,
        username: ADMIN.username,
        password: ADMIN.password,
        confirm: ADMIN.password,
      });
      expect(response.headers.get("Set-Cookie")).toMatch(
        /^__Host-allset_session=.*; Secure$/,
      );
      expect(response.headers.get("Strict-Transport-Security")).toContain(
        "max-age=",
      );
      expect((await client.request("/api/summary")).status).toBe(200);
    } finally {
      await started.dispose();
    }
  });

  it("資料庫與金鑰不可放在同一個目錄", async () => {
    await expect(
      startTestRuntime({
        ALLSET_SECRETS_DIR: undefined,
        ALLSET_DATA_DIR: "./secrets",
      }),
    ).rejects.toThrow(/must be different directories/);
  });
});
