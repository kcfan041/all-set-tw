// 本機 BROWSER binding：以上游實際使用的 @cloudflare/puppeteer 與 sources/browser.ts
// 的共用函式驅動本機 Chromium。找不到瀏覽器時整組略過（結果會標示為 skipped）。
import puppeteer from "@cloudflare/puppeteer";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  closeBrowserSession,
  connectBrowserWithCancellation,
  launchBrowserWithRetry,
} from "../../apps/worker/src/sources/browser";
import { LocalBrowserBinding } from "../src/browser/binding";

const executablePath = [
  process.env.ALLSET_TEST_BROWSER,
  process.env.ALLSET_BROWSER_EXECUTABLE,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((candidate) => candidate && existsSync(candidate));

const sandbox = process.env.ALLSET_BROWSER_SANDBOX !== "false";

describe.skipIf(!executablePath)("本機瀏覽器 binding", () => {
  let binding: LocalBrowserBinding;
  let fetcher: Fetcher;
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === "/login") {
        response.setHeader("Set-Cookie", "session=abc123; Path=/; HttpOnly");
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(
          '<title>模擬登入頁</title><form><input id="user"><input id="pass" type="password"><button id="go" type="button" onclick="document.title=\'已登入 \'+document.getElementById(\'user\').value">登入</button></form>',
        );
        return;
      }
      if (request.url === "/whoami") {
        response.setHeader("Content-Type", "application/json");
        response.end(
          JSON.stringify({
            cookie: request.headers.cookie ?? null,
            ua: request.headers["user-agent"],
          }),
        );
        return;
      }
      response.statusCode = 404;
      response.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const create = (maxSessions = 2) => {
    binding = new LocalBrowserBinding({
      executablePath: executablePath!,
      maxSessions,
      sandbox,
      headless: true,
      // 啟動失敗時把原因印出來（例如主機不允許 sandbox）。
      log: (event) => console.error(JSON.stringify(event)),
    });
    fetcher = binding.asBinding();
  };
  afterEach(async () => {
    await binding?.dispose();
  });

  it("上游的 launchBrowserWithRetry 可取得 session 並操作頁面", async () => {
    create();
    const browser = await launchBrowserWithRetry(fetcher as never, {
      keep_alive: 60_000,
    });
    expect(browser.sessionId()).toMatch(/^[0-9a-f-]{36}$/);
    const page = await browser.newPage();
    await page.setUserAgent("AllSetTest/1.0");
    await page.goto(`${origin}/login`, { waitUntil: "domcontentloaded" });
    expect(await page.title()).toBe("模擬登入頁");
    await page.type("#user", "synthetic-user");
    await page.click("#go");
    expect(await page.title()).toBe("已登入 synthetic-user");
    // Cookie 留在這個 session 內，後續請求會帶上；自訂 User-Agent 生效。
    const who = await page.evaluate(
      async (url) => (await fetch(url)).json(),
      `${origin}/whoami`,
    );
    expect(who).toEqual({ cookie: "session=abc123", ua: "AllSetTest/1.0" });
    expect(await page.screenshot({ type: "png" })).toBeInstanceOf(Uint8Array);

    expect(await closeBrowserSession(fetcher as never, browser)).toBe(true);
    expect(binding.activeSessionCount()).toBe(0);
  }, 60_000);

  it("可中斷連線後以 sessionId 重新接回同一個瀏覽器（OTP 等待流程）", async () => {
    create();
    const browser = await launchBrowserWithRetry(fetcher as never, {
      keep_alive: 60_000,
    });
    const sessionId = browser.sessionId();
    const page = await browser.newPage();
    await page.goto(`${origin}/login`, { waitUntil: "domcontentloaded" });
    await page.type("#user", "waiting-for-otp");

    // 使用中的 session 帶有 connectionId，不能被第二個連線接走。
    const [busy] = await puppeteer.sessions(fetcher as never);
    expect(busy).toMatchObject({ sessionId });
    expect(busy!.connectionId).toBeTruthy();
    await expect(
      puppeteer.connect(fetcher as never, sessionId),
    ).rejects.toThrow(/Unable to connect to existing session/);

    await browser.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const [idle] = await puppeteer.sessions(fetcher as never);
    expect(idle!.connectionId).toBeUndefined();

    const again = await connectBrowserWithCancellation(
      fetcher as never,
      sessionId,
    );
    const pages = await again.pages();
    const restored = pages.find((candidate) =>
      candidate.url().endsWith("/login"),
    );
    expect(restored).toBeTruthy();
    expect(
      await restored!.$eval(
        "#user",
        (input) => (input as HTMLInputElement).value,
      ),
    ).toBe("waiting-for-otp");
    await closeBrowserSession(fetcher as never, again);
  }, 60_000);

  it("超過同時 session 上限時回報容量不足，上游轉成可重試的 BROWSER_BUSY", async () => {
    create(1);
    const first = await launchBrowserWithRetry(fetcher as never);
    expect(
      (await puppeteer.limits(fetcher as never)).allowedBrowserAcquisitions,
    ).toBe(0);
    const error = await launchBrowserWithRetry(fetcher as never).catch(
      (reason: unknown) => reason,
    );
    expect(error).toMatchObject({
      name: "BrowserRunCapacityError",
      kind: "rate_limit",
    });
    await closeBrowserSession(fetcher as never, first);
    expect(
      (await puppeteer.limits(fetcher as never)).allowedBrowserAcquisitions,
    ).toBe(1);
  }, 60_000);

  it("閒置超過 keep_alive 的 session 會自動關閉並留下紀錄", async () => {
    create();
    const browser = await launchBrowserWithRetry(fetcher as never, {
      keep_alive: 1_500,
    });
    await browser.disconnect();
    const deadline = Date.now() + 15_000;
    while (binding.activeSessionCount() > 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 200));
    expect(binding.activeSessionCount()).toBe(0);
    const history = await puppeteer.history(fetcher as never);
    expect(history[0]).toMatchObject({
      closeReasonText: expect.stringContaining("Idle timeout"),
    });
  }, 60_000);

  it("同步被取消時瀏覽器隨之關閉", async () => {
    create();
    const controller = new AbortController();
    const browser = await launchBrowserWithRetry({
      fetch: binding.fetch,
      syncSignal: controller.signal,
    } as never);
    expect(binding.activeSessionCount()).toBe(1);
    void browser;
    controller.abort(new Error("sync timed out"));
    const deadline = Date.now() + 10_000;
    while (binding.activeSessionCount() > 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(binding.activeSessionCount()).toBe(0);
  }, 60_000);
});
