// Cloudflare Browser Rendering（BROWSER binding）的本機實作。
//
// 上游透過 @cloudflare/puppeteer 與 binding 溝通，協定只有幾個 HTTP 端點加上一條
// 轉送 CDP 訊息的 WebSocket。這裡在本機以相同協定提供服務，每個 session 對應一個
// 獨立的 Chromium 程序，因此連接器與 SDK 的程式碼完全不需要修改：
//
//   POST   /v1/devtools/browser?keep_alive=<ms>   取得新的瀏覽器 session
//   GET    /v1/devtools/browser/<id> (Upgrade)    連上 session 的 CDP
//   DELETE /v1/devtools/browser/<id>              關閉 session
//   GET    /v1/sessions | /v1/limits | /v1/history
//
// 與雲端服務的差異：沒有每日使用額度與 20 秒一個的啟動頻率限制，只有本機同時
// session 數上限；瀏覽器的對外連線來自這台主機的 IP。
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export type LocalBrowserOptions = {
  executablePath: string;
  /** 同時存在的瀏覽器 session 上限。 */
  maxSessions: number;
  /** 預設啟用 Chromium sandbox；只有在容器無法提供時才由使用者明確關閉。 */
  sandbox: boolean;
  headless: boolean;
  /** 例如 http://proxy:3128；未設定時直接連線。 */
  proxyServer?: string;
  /** 瀏覽器看到的時區（使用者的時區，不是伺服器行程的 UTC）。 */
  timezone?: string;
  extraArgs?: string[];
  /** 單一 session 的最長存活時間。 */
  maxSessionMs?: number;
  launchTimeoutMs?: number;
  profileRoot?: string;
  log?: (event: Record<string, unknown>) => void;
};

const DEFAULT_KEEP_ALIVE_MS = 60_000;
const MAX_KEEP_ALIVE_MS = 10 * 60_000;
const DEFAULT_MAX_SESSION_MS = 30 * 60_000;
const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000;
const HISTORY_LIMIT = 50;

/** Chromium 自己的背景服務（更新、時間校正、帳號、安全瀏覽清單等）使用的主機。 */
export const BACKGROUND_SERVICE_HOSTS = [
  "accounts.google.com",
  "clients1.google.com",
  "clients2.google.com",
  "clients3.google.com",
  "clients4.google.com",
  "clients5.google.com",
  "clients6.google.com",
  "clientservices.googleapis.com",
  "content-autofill.googleapis.com",
  "optimizationguide-pa.googleapis.com",
  "safebrowsing.googleapis.com",
  "update.googleapis.com",
  "*.gvt1.com",
  "*.gvt2.com",
] as const;

type Session = {
  id: string;
  process: ChildProcess;
  wsEndpoint: string;
  profileDirectory: string;
  startTime: number;
  keepAliveMs: number;
  lastActivity: number;
  connectionId?: string;
  connectionStartTime?: number;
  upstream?: WebSocket;
  idleTimer: ReturnType<typeof setInterval>;
  closed: boolean;
};

type HistoryEntry = {
  sessionId: string;
  startTime: number;
  endTime: number;
  closeReason: number;
  closeReasonText: string;
};

/** workerd 的 server-side WebSocket 介面中，SDK 實際用到的部分。 */
class BridgeSocket extends EventTarget {
  constructor(
    private readonly upstream: WebSocket,
    private readonly onSend: () => void,
  ) {
    super();
  }
  accept() {}
  send(message: string | ArrayBuffer) {
    this.onSend();
    this.upstream.send(message);
  }
  close() {
    try {
      this.upstream.close();
    } catch {
      // 已關閉。
    }
  }
}

function event(type: string, fields: Record<string, unknown>) {
  return Object.assign(new Event(type), fields);
}

function json(body: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/**
 * 瀏覽器只需要找得到執行檔、家目錄、暫存目錄與顯示環境。
 * 伺服器的其他環境變數（加密金鑰、AI 的 API key、資料路徑…）一律不傳給它：
 * 瀏覽器會載入銀行以外也可能含第三方內容的網頁，它的行程環境不應該有任何機密。
 */
const BROWSER_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "DBUS_SESSION_BUS_ADDRESS",
  "FONTCONFIG_FILE",
  "FONTCONFIG_PATH",
  // Windows
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "PATHEXT",
  "COMSPEC",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "USERNAME",
  "USERDOMAIN",
  "COMPUTERNAME",
]);

export function browserEnvironment(
  source: Record<string, string | undefined>,
  timezone?: string,
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (BROWSER_ENV_ALLOWLIST.has(upper) || upper.startsWith("LC_"))
      environment[name] = value;
  }
  // 伺服器行程固定跑在 UTC；瀏覽器要像一台在使用者時區的電腦，銀行網站才不會看到異常的時區。
  if (timezone) environment.TZ = timezone;
  return environment;
}

export class LocalBrowserBinding {
  private readonly sessions = new Map<string, Session>();
  private readonly history: HistoryEntry[] = [];
  private launching = 0;
  private disposed = false;

  constructor(private readonly options: LocalBrowserOptions) {}

  /** 與 Fetcher.fetch 相同的呼叫方式；不建立 Request，以免遺失 Upgrade 標頭。 */
  fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request ? request.url : String(input));
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers ?? request?.headers);
    const signal = init?.signal ?? request?.signal ?? undefined;
    const segments = url.pathname.split("/").filter(Boolean);

    if (this.disposed) return json({ error: "Browser is shutting down." }, 503);

    if (url.pathname === "/v1/limits" && method === "GET")
      return json(this.limits());
    if (url.pathname === "/v1/sessions" && method === "GET")
      return json({ sessions: this.listSessions() });
    if (url.pathname === "/v1/history" && method === "GET")
      return json({ history: this.history });

    if (segments[0] === "v1" && segments[1] === "devtools") {
      if (segments[2] !== "browser") return json({ error: "Not found." }, 404);
      const sessionId = segments[3]
        ? decodeURIComponent(segments[3])
        : undefined;
      if (!sessionId && method === "POST")
        return this.acquire(url.searchParams, signal ?? undefined);
      if (sessionId && method === "DELETE") {
        const closed = await this.close(sessionId, 1, "Closed by client", 750);
        return closed
          ? json({ status: "closed" })
          : json({ error: "Session not found." }, 404);
      }
      if (
        sessionId &&
        method === "GET" &&
        headers.get("Upgrade")?.toLowerCase() === "websocket"
      )
        return this.connect(sessionId);
    }
    return json({ error: "Not found." }, 404);
  };

  asBinding(): Fetcher {
    return { fetch: this.fetch } as unknown as Fetcher;
  }

  private limits() {
    const active = this.sessions.size + this.launching;
    const allowed = Math.max(0, this.options.maxSessions - active);
    return {
      activeSessions: [...this.sessions.keys()].map((id) => ({ id })),
      maxConcurrentSessions: this.options.maxSessions,
      allowedBrowserAcquisitions: allowed,
      // 沒有空位時，最快要等到某個 session 閒置逾時。
      timeUntilNextAllowedBrowserAcquisition: allowed > 0 ? 0 : 5_000,
    };
  }

  private listSessions() {
    return [...this.sessions.values()].map((session) => ({
      sessionId: session.id,
      startTime: session.startTime,
      ...(session.connectionId
        ? {
            connectionId: session.connectionId,
            connectionStartTime: session.connectionStartTime,
          }
        : {}),
    }));
  }

  private async acquire(
    params: URLSearchParams,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (this.sessions.size + this.launching >= this.options.maxSessions) {
      return json(
        { error: "Local browser session limit reached (rate limit)." },
        429,
        { "Retry-After": "5" },
      );
    }
    const requested = Number(params.get("keep_alive"));
    const keepAliveMs =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, MAX_KEEP_ALIVE_MS)
        : DEFAULT_KEEP_ALIVE_MS;

    this.launching += 1;
    try {
      const session = await this.launch(keepAliveMs);
      if (signal?.aborted) {
        await this.close(session.id, 2, "Acquisition cancelled");
        return json({ error: "Acquisition cancelled." }, 503);
      }
      return json({ sessionId: session.id });
    } catch (error) {
      this.options.log?.({
        event: "local_browser_launch_failed",
        error: error instanceof Error ? error.message : String(error),
      });
      return json({ error: "Unable to launch the local browser." }, 500);
    } finally {
      this.launching -= 1;
    }
  }

  private chromiumArguments(profileDirectory: string) {
    const args = [
      `--user-data-dir=${profileDirectory}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      // 關閉與同步無關的背景連線與遙測。
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-domain-reliability",
      "--disable-sync",
      "--disable-breakpad",
      "--disable-crash-reporter",
      "--metrics-recording-only",
      "--no-pings",
      "--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,NetworkTimeServiceQuerying",
      "--disable-extensions",
      "--disable-default-apps",
      "--disable-component-extensions-with-background-pages",
      "--disable-client-side-phishing-detection",
      "--no-service-autorun",
      // 上面的參數仍擋不住全部的背景連線（以封包擷取確認過：時間校正、帳號服務、
      // 元件更新仍會發生），所以再讓這些只供 Chromium 自己使用的主機無法解析。
      // 清單不含 www.google.com／gstatic.com：銀行頁面的 reCAPTCHA 需要它們。
      `--host-resolver-rules=${BACKGROUND_SERVICE_HOSTS.map((host) => `MAP ${host} ~NOTFOUND`).join(", ")}`,
      "--password-store=basic",
      "--use-mock-keychain",
      "--disable-dev-shm-usage",
      "--window-size=1280,800",
      "--lang=zh-TW",
    ];
    if (this.options.headless) args.push("--headless=new", "--hide-scrollbars");
    if (!this.options.sandbox) args.push("--no-sandbox");
    if (this.options.proxyServer)
      args.push(`--proxy-server=${this.options.proxyServer}`);
    args.push(...(this.options.extraArgs ?? []), "about:blank");
    return args;
  }

  private launch(keepAliveMs: number): Promise<Session> {
    const profileDirectory = mkdtempSync(
      path.join(this.options.profileRoot ?? tmpdir(), "allset-browser-"),
    );
    const child = spawn(
      this.options.executablePath,
      this.chromiumArguments(profileDirectory),
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: browserEnvironment(process.env, this.options.timezone),
      },
    );
    const removeProfile = () => {
      try {
        rmSync(profileDirectory, {
          recursive: true,
          force: true,
          maxRetries: 3,
        });
      } catch {
        // 暫存目錄清除失敗不影響同步結果。
      }
    };

    return new Promise<Session>((resolve, reject) => {
      let settled = false;
      let stderr = "";
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        removeProfile();
        reject(error);
      };
      const timer = setTimeout(
        () => fail(new Error("Timed out waiting for Chromium to start.")),
        this.options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS,
      );
      child.once("error", (error) => fail(error));
      child.once("exit", (code) => {
        fail(
          new Error(
            `Chromium exited before it was ready (code ${code}): ${stderr
              .split("\n")
              .filter(Boolean)
              .slice(-3)
              .join(" | ")
              .slice(0, 500)}`,
          ),
        );
      });
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => {
        if (settled) return;
        stderr = (stderr + chunk).slice(-8_192);
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
        if (!match) return;
        settled = true;
        clearTimeout(timer);
        child.stderr!.removeAllListeners("data");
        child.stderr!.resume();
        const now = Date.now();
        const session: Session = {
          id: randomUUID(),
          process: child,
          wsEndpoint: match[1]!,
          profileDirectory,
          startTime: now,
          keepAliveMs,
          lastActivity: now,
          idleTimer: setInterval(() => this.checkIdle(session), 1_000),
          closed: false,
        };
        session.idleTimer.unref?.();
        child.removeAllListeners("exit");
        child.once("exit", () => {
          this.finalize(session, 3, "Browser process exited");
          removeProfile();
        });
        this.sessions.set(session.id, session);
        resolve(session);
      });
    });
  }

  private checkIdle(session: Session) {
    const now = Date.now();
    const maxSessionMs = this.options.maxSessionMs ?? DEFAULT_MAX_SESSION_MS;
    if (now - session.startTime >= maxSessionMs) {
      void this.close(session.id, 4, "Maximum session lifetime reached");
      return;
    }
    // 與雲端相同：keep_alive 是沒有任何 CDP 指令的閒置上限。
    if (now - session.lastActivity >= session.keepAliveMs)
      void this.close(session.id, 5, "Idle timeout (keep_alive) reached");
  }

  private async connect(sessionId: string): Promise<Response> {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed)
      return json({ error: "Session not found." }, 404);
    if (session.connectionId)
      return json({ error: "Session already has an active connection." }, 409);

    const upstream = new WebSocket(session.wsEndpoint);
    try {
      await new Promise<void>((resolve, reject) => {
        upstream.addEventListener("open", () => resolve(), { once: true });
        upstream.addEventListener(
          "error",
          () => reject(new Error("Unable to reach the browser.")),
          { once: true },
        );
      });
    } catch {
      return json({ error: "Unable to connect to the browser session." }, 502);
    }

    const socket = new BridgeSocket(upstream, () => {
      session.lastActivity = Date.now();
    });
    session.connectionId = randomUUID();
    session.connectionStartTime = Date.now();
    session.upstream = upstream;
    session.lastActivity = Date.now();
    upstream.addEventListener("message", (message) => {
      socket.dispatchEvent(event("message", { data: message.data }));
    });
    upstream.addEventListener("close", () => {
      if (session.upstream === upstream) {
        session.upstream = undefined;
        session.connectionId = undefined;
        session.connectionStartTime = undefined;
        // 斷線後重新起算閒置時間，讓等待 OTP 的 session 留到 keep_alive。
        session.lastActivity = Date.now();
      }
      socket.dispatchEvent(event("close", { code: 1000, reason: "" }));
    });
    upstream.addEventListener("error", () => {
      socket.dispatchEvent(event("error", { message: "Browser socket error" }));
    });

    // undici 的 Response 不接受 101；SDK 只讀取 response.webSocket。
    return Object.assign(new Response(null, { status: 200 }), {
      webSocket: socket,
    });
  }

  private finalize(session: Session, reason: number, text: string) {
    if (session.closed) return;
    session.closed = true;
    clearInterval(session.idleTimer);
    this.sessions.delete(session.id);
    try {
      session.upstream?.close();
    } catch {
      // 已關閉。
    }
    this.history.unshift({
      sessionId: session.id,
      startTime: session.startTime,
      endTime: Date.now(),
      closeReason: reason,
      closeReasonText: text,
    });
    this.history.length = Math.min(this.history.length, HISTORY_LIMIT);
  }

  /** 實際啟動一次 Chromium 再關閉；用來在啟動時及早發現 sandbox 或相依套件問題。 */
  async selfTest(
    /** 啟動後維持開啟多久再關閉；診斷（例如觀察背景連線）時使用。 */
    holdMs = 0,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      const session = await this.launch(
        Math.max(DEFAULT_KEEP_ALIVE_MS, holdMs + 5_000),
      );
      if (holdMs > 0)
        await new Promise((resolve) => setTimeout(resolve, holdMs));
      await this.close(session.id, 7, "Self test");
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async close(
    sessionId: string,
    reason: number,
    text: string,
    /** 先給瀏覽器這麼久自行結束（用戶端通常同時送出了 CDP 的 Browser.close）。 */
    graceMs = 0,
  ) {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const child = session.process;
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    if (graceMs > 0 && !exited()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, graceMs);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this.finalize(session, reason, text);
    if (!exited()) {
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => {
          child.kill("SIGKILL");
        }, 3_000);
        child.once("exit", () => {
          clearTimeout(force);
          resolve();
        });
        child.kill("SIGTERM");
      });
    }
    return true;
  }

  activeSessionCount() {
    return this.sessions.size;
  }

  async dispose() {
    this.disposed = true;
    await Promise.all(
      [...this.sessions.keys()].map((id) => this.close(id, 6, "Shutdown")),
    );
  }
}
