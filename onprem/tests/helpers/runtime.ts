import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type Environment } from "../../src/config";
import { createRuntime } from "../../src/runtime";

export const MIGRATIONS_DIRECTORY = fileURLToPath(
  new URL("../../../apps/worker/migrations/", import.meta.url),
);

export function temporaryDirectory(prefix = "allset-test-") {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  return {
    directory,
    remove() {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

/** 不帶任何 Cloudflare 設定的最小環境。 */
export function testEnvironment(
  root: string,
  overrides: Environment = {},
): Environment {
  const assets = path.join(root, "web");
  mkdirSync(assets, { recursive: true });
  writeFileSync(
    path.join(assets, "index.html"),
    "<!doctype html><title>ALL SET</title>",
  );
  writeFileSync(path.join(assets, "site.webmanifest"), '{"name":"ALL SET"}');
  return {
    ALLSET_DATA_DIR: path.join(root, "data"),
    ALLSET_SECRETS_DIR: path.join(root, "secrets"),
    ALLSET_MIGRATIONS_DIR: MIGRATIONS_DIRECTORY,
    ALLSET_ASSETS_DIR: assets,
    ALLSET_BROWSER_ENABLED: "false",
    ...overrides,
  };
}

export async function startTestRuntime(overrides: Environment = {}) {
  const temporary = temporaryDirectory();
  const environment = testEnvironment(temporary.directory, overrides);
  const created = await createRuntime(loadConfig(environment), { environment });
  // 測試直接呼叫 handler，沒有真的 TCP 連線；預設視為從本機連入。
  const runtime = {
    ...created,
    handler: (
      request: Request,
      info: { remoteAddress?: string } = { remoteAddress: LOCAL_PEER },
    ) => created.handler(request, info),
  };
  return {
    runtime,
    environment,
    root: temporary.directory,
    async dispose() {
      await runtime.stop();
      temporary.remove();
    },
  };
}

export const ORIGIN = "http://localhost:8787";
export const LOCAL_PEER = "127.0.0.1";

/** 模擬瀏覽器：保存 Cookie，並在寫入請求附上同源的 Origin。 */
export class TestClient {
  private readonly jar = new Map<string, string>();

  constructor(
    private readonly handler: (request: Request) => Promise<Response>,
    private readonly origin = ORIGIN,
  ) {}

  async request(
    pathname: string,
    init: RequestInit & { sameOrigin?: boolean } = {},
  ) {
    const headers = new Headers(init.headers);
    const url = new URL(pathname, this.origin);
    if (!headers.has("Host")) headers.set("Host", url.host);
    if (this.jar.size > 0 && !headers.has("Cookie"))
      headers.set(
        "Cookie",
        [...this.jar].map(([name, value]) => `${name}=${value}`).join("; "),
      );
    const method = (init.method ?? "GET").toUpperCase();
    if (method !== "GET" && init.sameOrigin !== false && !headers.has("Origin"))
      headers.set("Origin", this.origin);
    const response = await this.handler(new Request(url, { ...init, headers }));
    for (const setCookie of response.headers.getSetCookie()) {
      const [pair] = setCookie.split(";");
      const index = pair!.indexOf("=");
      const name = pair!.slice(0, index);
      const value = pair!.slice(index + 1);
      // 空值（Max-Age=0）代表刪除。
      if (value) this.jar.set(name, value);
      else this.jar.delete(name);
    }
    return response;
  }

  form(pathname: string, fields: Record<string, string | string[]>) {
    const body = new URLSearchParams();
    for (const [name, value] of Object.entries(fields))
      for (const item of Array.isArray(value) ? value : [value])
        body.append(name, item);
    return this.request(pathname, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  }

  json(pathname: string, method: string, body?: unknown) {
    return this.request(pathname, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
}

export const ADMIN = { username: "admin", password: "correct-horse-battery" };

/** 完成首次設定並回傳已登入的 client。 */
export async function setUpAdministrator(runtime: {
  handler: (request: Request) => Promise<Response>;
  issueSetupTokenIfNeeded: () => string | undefined;
}) {
  const token = runtime.issueSetupTokenIfNeeded();
  if (!token) throw new Error("Administrator already exists.");
  const client = new TestClient(runtime.handler);
  const response = await client.form("/onprem/setup", {
    token,
    username: ADMIN.username,
    password: ADMIN.password,
    confirm: ADMIN.password,
  });
  if (response.status !== 303)
    throw new Error(`Setup failed with HTTP ${response.status}`);
  return client;
}
