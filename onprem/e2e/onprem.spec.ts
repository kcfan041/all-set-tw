// 地端專屬的端到端流程：真實瀏覽器、真實伺服器、真實資料庫，沒有任何模擬的 API。
import { expect, test, type Page } from "@playwright/test";
import { E2E_ACCOUNT, E2E_ORIGIN, STORAGE_STATE } from "./account";

const signedIn = { storageState: STORAGE_STATE };

async function signIn(page: Page, password = E2E_ACCOUNT.password) {
  await page.goto("/onprem/login");
  await page.locator("#username").fill(E2E_ACCOUNT.username);
  await page.locator("#password").fill(password);
  await page.getByRole("button", { name: "登入" }).click();
}

test.describe("未登入", () => {
  test("頁面導向登入頁，API 回 401，錯誤的密碼不能登入", async ({
    page,
    request,
  }) => {
    await page.goto("/#/assets");
    await expect(page).toHaveURL(/\/onprem\/login\?next=/);
    expect((await request.get("/api/summary")).status()).toBe(401);
    expect((await request.get("/onprem/health")).status()).toBe(200);

    await signIn(page, "definitely-not-the-password");
    await expect(page).toHaveURL(/\/onprem\/login/);
    await expect(page.getByText("帳號或密碼不正確")).toBeVisible();
    expect((await page.request.get("/api/summary")).status()).toBe(401);
  });
});

test.describe("已登入", () => {
  test.use(signedIn);

  test("前端以真實的 API 載入每個主要頁面，沒有 CSP 違規或主控台錯誤", async ({
    page,
  }) => {
    const problems: string[] = [];
    const api = new Map<string, number>();
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(message.text());
    });
    page.on("pageerror", (error) => problems.push(String(error)));
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith("/api/"))
        api.set(url.pathname, response.status());
    });

    await page.goto("/");
    await expect(page.getByText("總覽").first()).toBeVisible();
    for (const view of ["assets", "activity", "settings", "overview"]) {
      await page.goto(`/#/${view}`);
      await page.waitForLoadState("networkidle");
    }

    expect(api.get("/api/runtime")).toBe(200);
    // 首頁與各分頁實際會呼叫十幾個 API；數量明顯變少代表頁面沒有真的載入。
    expect(api.size).toBeGreaterThanOrEqual(10);
    expect(
      [...api].filter(([, status]) => status >= 400),
      "每個前端呼叫的 API 都應該成功",
    ).toEqual([]);
    expect(problems).toEqual([]);

    // 主機層的安全標頭套用在前端頁面上；主機層自己的頁面另外有嚴格的 CSP。
    const shell = await page.request.get("/");
    expect(shell.headers()["x-frame-options"]).toBe("DENY");
    expect(shell.headers()["x-content-type-options"]).toBe("nosniff");
    const account = await page.request.get("/onprem/account");
    expect(account.headers()["content-security-policy"]).toContain(
      "default-src 'none'",
    );
  });

  test("寫入的資料存進資料庫，重新整理後仍顯示在資產頁", async ({ page }) => {
    const name = `E2E 測試資產 ${Date.now()}`;
    const created = await page.request.post("/api/manual-assets", {
      headers: { Origin: E2E_ORIGIN },
      data: {
        name,
        category: "other",
        currency: "TWD",
        value: 123_456,
        date: "2026-12-01",
      },
    });
    expect(created.ok(), await created.text()).toBe(true);

    await page.goto("/#/assets");
    await expect(page.getByText(name).first()).toBeVisible();
    await page.reload();
    await expect(page.getByText(name).first()).toBeVisible();

    // 沒有同源的 Origin 時，寫入會被擋下（CSRF 防護）。
    const crossSite = await page.request.post("/api/manual-assets", {
      headers: { Origin: "https://evil.example" },
      data: { name: "x", category: "other", currency: "TWD", value: 1 },
    });
    expect(crossSite.status()).toBe(403);
  });

  test("帳號頁建立的唯讀權杖可以讀取、不能寫入，撤銷後失效", async ({
    page,
    playwright,
  }) => {
    await page.goto("/onprem/account");
    await page.locator("#name").fill("e2e read-only");
    // 建立長期憑證前要再輸入一次密碼。
    await page.locator("#token-password").fill(E2E_ACCOUNT.password);
    await page.getByRole("button", { name: "建立權杖" }).click();
    const token = /ast_[A-Za-z0-9_-]+/.exec(
      await page.locator("body").innerText(),
    )?.[0];
    expect(token).toBeTruthy();

    // 另一個沒有 Cookie 的用戶端，只帶權杖。
    const client = await playwright.request.newContext({
      baseURL: E2E_ORIGIN,
      extraHTTPHeaders: { Authorization: `Bearer ${token}` },
    });
    expect((await client.get("/api/summary")).status()).toBe(200);
    const write = await client.post("/api/manual-assets", {
      data: { name: "x", category: "other", currency: "TWD", value: 1 },
    });
    expect(write.status()).toBe(403);

    await page.goto("/onprem/account");
    await page
      .locator('form[action="/onprem/account/tokens/revoke"] button')
      .first()
      .click();
    expect((await client.get("/api/summary")).status()).toBe(401);
    await client.dispose();
  });
});

test.describe("登出", () => {
  test("登出後 session 失效，回到登入頁", async ({ page }) => {
    // 自己登入一次：登出會讓 session 在伺服器端失效，不能用共用的那一個。
    await signIn(page);
    await expect(page).not.toHaveURL(/\/onprem\/login/);
    expect((await page.request.get("/api/summary")).status()).toBe(200);
    const cookies = await page.context().cookies();

    await page.goto("/onprem/account");
    await page.getByRole("button", { name: "登出" }).click();
    await expect(page).toHaveURL(/\/onprem\/login/);
    expect((await page.request.get("/api/summary")).status()).toBe(401);

    // 把登出前的 Cookie 放回去也沒有用。
    await page.context().addCookies(cookies);
    expect((await page.request.get("/api/summary")).status()).toBe(401);
  });
});
