import { expect, test } from "@playwright/test";

/** 只比對 API 路徑；開發模式的 `/@fs/.../shared/api/*.ts` 模組不得被當成 API 攔截。 */
function isApiPath(prefix: string) {
  return (url: URL) => url.pathname.startsWith(prefix);
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith("/api/")) {
      await route.continue();
      return;
    }
    let body: unknown;
    if (path === "/api/runtime") body = { demoMode: true };
    else if (path === "/api/summary")
      body = {
        totalAssetsTwd: 0,
        totalLiabilitiesTwd: 0,
        netWorthTwd: 0,
        monthlyIncomeTwd: 0,
        monthlyExpenseTwd: 0,
        accounts: 0,
        investments: 0,
        transactions: 0,
      };
    else if (path === "/api/bank") body = { accounts: [], transactions: [] };
    else if (path === "/api/investments") body = [];
    else if (path === "/api/investment-transactions") body = [];
    else if (path === "/api/invoices") body = [];
    else if (path === "/api/activity/invoice-mappings") body = [];
    else if (path === "/api/activity/earliest-month") body = { month: null };
    else if (path === "/api/activity/invoice-matching-rules") body = [];
    else if (path === "/api/manual-assets") body = [];
    else if (path === "/api/exchange-rates") body = [];
    else if (path === "/api/history/net-worth/chart") body = [];
    else if (path === "/api/sync-jobs") body = [];
    else if (path === "/api/sync-reports/latest") body = null;
    else if (path === "/api/classification/categories")
      body = [
        { id: "food", label: "餐飲", sortOrder: 1, isSystem: true },
        { id: "other", label: "未分類", sortOrder: 2, isSystem: true },
      ];
    else if (path === "/api/classification/rules") body = [];
    else if (path.includes("/connectors/") && path.endsWith("/settings"))
      body = { configured: false, publicConfig: {} };
    else throw new Error(`Unexpected API request in E2E mock: ${path}`);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
});

test("excludes a bank transaction from activity calculations and restores it", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", {
      configurable: true,
      value: true,
    });
  });
  let excludedFromCalculation = false;
  const month = new Date().toISOString().slice(0, 7);

  await page.route(isApiPath("/api/bank"), async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        accounts: [
          {
            id: "account-1",
            connectorId: "cathaybk",
            sourceId: "account-source-1",
            institutionName: "測試銀行",
            accountName: "活期帳戶",
            accountType: "checking",
            currency: "TWD",
          },
        ],
        transactions: [
          {
            id: "transaction-1",
            connectorId: "cathaybk",
            accountId: "account-1",
            sourceId: "transaction-source-1",
            postedDate: `${month}-07`,
            amount: -8318,
            currency: "TWD",
            description: "台新卡費",
            status: "posted",
            excludedFromCalculation,
            classification: {
              categoryId: "other",
              label: "未分類",
              source: "fallback",
            },
          },
        ],
      }),
    });
  });
  await page.route(
    "**/api/bank/transactions/transaction-1/calculation",
    async (route) => {
      const body = route.request().postDataJSON() as {
        excludedFromCalculation: boolean;
      };
      excludedFromCalculation = body.excludedFromCalculation;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ success: true, excludedFromCalculation }),
      });
    },
  );

  await page.goto("/#/activity");
  const expenseSlice = page.getByRole("button", {
    name: "未分類 100.0% NT$8,318",
  });
  await expect(expenseSlice).toBeVisible();

  await page.getByRole("button", { name: "查看 台新卡費 活動詳情" }).click();
  await expect(page.getByRole("heading", { name: "活動明細" })).toBeVisible();
  await page
    .getByRole("checkbox", { name: "排除 台新卡費 的統計計算" })
    .click();
  const calculationDialog = page.getByRole("dialog", {
    name: "排除統計計算",
  });
  await expect(calculationDialog).toBeVisible();
  await expect(
    calculationDialog.getByRole("checkbox", {
      name: "同時新增分類規則",
    }),
  ).not.toBeChecked();
  await calculationDialog.getByRole("button", { name: "取消" }).click();
  await expect(calculationDialog).toBeHidden();
  await expect(
    page.getByRole("checkbox", { name: "排除 台新卡費 的統計計算" }),
  ).not.toBeChecked();
  await expect(expenseSlice).toBeVisible();

  await page
    .getByRole("checkbox", { name: "排除 台新卡費 的統計計算" })
    .click();
  await calculationDialog.getByRole("button", { name: "確認排除" }).click();
  await expect(calculationDialog).toBeHidden();
  await expect(
    page.getByRole("checkbox", { name: "恢復 台新卡費 的統計計算" }),
  ).toBeChecked();
  await expect(expenseSlice).toBeHidden();

  // 月收支列出不計入的筆數，「查看」後清單只剩已排除的活動。
  await page.getByRole("button", { name: "關閉活動明細" }).first().click();
  await expect(page.getByText("另有 1 筆不計入收支")).toBeVisible();
  await page.getByRole("button", { name: "查看", exact: true }).click();
  await expect(
    page.getByRole("heading", {
      name: `${Number(month.slice(5))} 月 · 不計入`,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "查看 台新卡費 活動詳情" }).click();
  await page
    .getByRole("checkbox", { name: "恢復 台新卡費 的統計計算" })
    .click();
  await expect(expenseSlice).toBeVisible();
  await expect(page.getByText("另有 1 筆不計入收支")).toBeHidden();
});

test("manually maps, manages, and separates a same-day invoice transaction on mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const month = new Date().toISOString().slice(0, 7);
  let mappings: Array<{
    invoiceId: string;
    transactionId: string | null;
    decision: "linked" | "separate";
    updatedAt: string;
  }> = [];
  let summaryPrefix: string | undefined;
  await page.route(isApiPath("/api/activity/invoice-matching-rules"), (route) =>
    route.fulfill({
      json: summaryPrefix
        ? [{ id: "rule", sellerName: "合成發票商店", summaryPrefix }]
        : [],
    }),
  );

  await page.route(
    isApiPath("/api/activity/invoice-mappings"),
    async (route) => {
      const request = route.request();
      const invoiceId = new URL(request.url()).pathname.split("/").at(-1)!;
      if (request.method() === "PUT") {
        const body = request.postDataJSON() as {
          transactionId: string;
          summaryPrefix?: string;
        };
        summaryPrefix = body.summaryPrefix;
        const preference = {
          invoiceId,
          transactionId: body.transactionId,
          decision: "linked" as const,
          updatedAt: new Date().toISOString(),
        };
        mappings = [preference];
        await route.fulfill({ json: preference });
        return;
      }
      if (request.method() === "DELETE") {
        const preference = {
          invoiceId,
          transactionId: null,
          decision: "separate" as const,
          updatedAt: new Date().toISOString(),
        };
        mappings = [preference];
        await route.fulfill({ json: preference });
        return;
      }
      await route.fulfill({ json: mappings });
    },
  );
  await page.route(isApiPath("/api/bank"), async (route) => {
    await route.fulfill({
      json: {
        accounts: [
          {
            id: "card-1",
            connectorId: "sinopac",
            sourceId: "card-source-1",
            institutionName: "測試銀行",
            accountName: "信用卡",
            accountType: "credit",
            currency: "TWD",
          },
        ],
        transactions: [
          {
            id: "synthetic-drink",
            connectorId: "sinopac",
            accountId: "card-1",
            sourceId: "transaction-source-1",
            postedDate: `${month}-06`,
            amount: -180,
            currency: "TWD",
            description: "測試飲料店",
            counterparty: "測試飲料店",
            status: "posted",
            excludedFromCalculation: false,
            classification: {
              categoryId: "food",
              label: "餐飲",
              source: "fallback",
            },
          },
          {
            id: "synthetic-meal",
            connectorId: "sinopac",
            accountId: "card-1",
            sourceId: "transaction-source-2",
            postedDate: `${month}-07`,
            amount: -250,
            currency: "TWD",
            description: "測試飲料分店",
            counterparty: "測試飲料分店",
            status: "posted",
            excludedFromCalculation: false,
            classification: {
              categoryId: "food",
              label: "餐飲",
              source: "fallback",
            },
          },
        ],
      },
    });
  });
  await page.route(isApiPath("/api/invoices"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    const invoice = {
      id: "invoice-1",
      connectorId: "einvoice",
      sourceId: "invoice-source-1",
      invoiceDate: `${month}-06T12:00:00.000Z`,
      invoiceNumber: "TEST-0001",
      sellerName: "合成發票商店",
      amount: 120,
    };
    await route.fulfill({
      json:
        path === "/api/invoices/invoice-1"
          ? {
              ...invoice,
              items: [
                {
                  id: "invoice-line-1",
                  sourceId: "invoice-line-source-1",
                  lineNumber: 1,
                  description: "測試品項",
                  quantity: 1,
                  unitPrice: 120,
                  amount: 120,
                },
              ],
            }
          : summaryPrefix
            ? [
                invoice,
                {
                  ...invoice,
                  id: "invoice-2",
                  sourceId: "invoice-source-2",
                  invoiceNumber: "TEST-0002",
                  invoiceDate: `${month}-07`,
                  amount: 40,
                },
              ]
            : [invoice],
    });
  });

  await page.goto("/#/activity");
  await page
    .getByRole("button", { name: "查看 合成發票商店 活動詳情" })
    .click();
  await expect(page.getByText("測試品項", { exact: true })).toBeVisible();
  await expect(page.getByText("尚未找到銀行／信用卡交易")).toBeVisible();
  await page.getByRole("button", { name: "配對交易" }).click();
  await expect(
    page.getByRole("heading", { name: "選擇候選交易" }),
  ).toBeVisible();
  await page
    .getByRole("button", {
      name: /^測試飲料店 測試銀行/,
    })
    .click();
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(
    page.getByRole("heading", { name: "確認合併這兩筆？" }),
  ).toBeVisible();
  await expect(page.getByText("差額 NT$60", { exact: true })).toBeVisible();
  await page
    .getByRole("checkbox", { name: "以後自動配對相同賣方與刷卡摘要" })
    .check();
  const prefixInput = page.getByRole("textbox", { name: "刷卡摘要開頭" });
  await prefixInput.fill("無關");
  await expect(page.getByRole("button", { name: "確認配對" })).toBeDisabled();
  await prefixInput.fill("測試飲料");
  await page.getByRole("button", { name: "確認配對" }).click();

  await expect(page.getByText("已完成配對並儲存配對規則")).toBeVisible();
  expect(summaryPrefix).toBe("測試飲料");
  await page.reload();
  await expect(
    page.getByRole("button", { name: "查看 測試飲料分店 活動詳情" }),
  ).toContainText("已配對發票");
  const mappedActivityRow = page.getByRole("button", {
    name: "查看 測試飲料店 活動詳情",
  });
  await expect(mappedActivityRow).toContainText("測試銀行 · 信用卡");
  await expect(mappedActivityRow).toContainText("餐飲");
  await expect(mappedActivityRow).toContainText("已配對發票");
  await mappedActivityRow.click();
  const detail = page.getByRole("dialog", { name: "活動明細" });
  await expect(
    detail
      .getByText("銀行／信用卡原始名稱")
      .locator("..")
      .getByText("測試飲料店", { exact: true }),
  ).toBeVisible();
  await expect(
    detail
      .getByText("發票商家名稱")
      .locator("..")
      .getByText("合成發票商店", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "管理配對" }).click();
  await page.getByRole("button", { name: "解除並保持分開" }).click();
  await expect(page.getByText("已解除配對，兩筆活動將保持分開")).toBeVisible();
  await expect(page.getByText("合成發票商店").first()).toBeVisible();
  await expect(page.getByText("測試飲料店").first()).toBeVisible();
});

// 預期依據：月份選單列到最早有資料的月份；選到目前 6 個月視窗以外時，
// 視窗對齊成讓該月份落在第 4 格再重新載入（後端單次區間上限為 12 個月）。資料皆為合成。
test("activity month list reaches the earliest data and loads that period", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const monthKey = (back: number) => {
    const now = new Date();
    const date = new Date(now.getFullYear(), now.getMonth() - back, 15);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  };
  const oldMonth = monthKey(14);
  const requestedRanges: string[] = [];
  await page.route(isApiPath("/api/activity/earliest-month"), (route) =>
    route.fulfill({ json: { month: monthKey(20) } }),
  );
  await page.route(isApiPath("/api/bank"), async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== "/api/bank") {
      await route.fallback();
      return;
    }
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    requestedRanges.push(`${from}..${to}`);
    const inRange = from <= oldMonth && oldMonth <= to;
    await route.fulfill({
      json: {
        accounts: [
          {
            id: "account-1",
            connectorId: "cathaybk",
            sourceId: "account-source-1",
            institutionName: "測試銀行",
            accountName: "活期帳戶",
            accountType: "checking",
            currency: "TWD",
          },
        ],
        transactions: inRange
          ? [
              {
                id: "old-transaction",
                connectorId: "cathaybk",
                accountId: "account-1",
                sourceId: "old-transaction",
                postedDate: `${oldMonth}-07`,
                amount: -1234,
                currency: "TWD",
                description: "合成舊交易",
                status: "posted",
                excludedFromCalculation: false,
                classification: {
                  categoryId: "other",
                  label: "未分類",
                  source: "fallback",
                },
              },
            ]
          : [],
      },
    });
  });

  await page.goto("/#/activity");
  const select = page.getByLabel("選擇活動月份");
  await expect(select.locator("option")).toHaveCount(21);
  await expect(
    page.getByRole("button", { name: "查看 合成舊交易 活動詳情" }),
  ).toHaveCount(0);

  await select.selectOption(oldMonth);
  await expect(
    page.getByRole("button", { name: "查看 合成舊交易 活動詳情" }).first(),
  ).toBeVisible();
  expect(requestedRanges.at(-1)).toBe(`${monthKey(17)}..${monthKey(12)}`);
  expect(requestedRanges[0]).toBe(`${monthKey(5)}..${monthKey(0)}`);
});

// 預期依據：趨勢圖依點的位置滾動（左兩格 −2、−1，中間不動，右兩格 +1、+2，不超過本月與最早月份）。
// 新區間的資料到齊前沿用上一組資料：不出現整頁載入，剛滾進來的月份顯示為載入中。資料皆為合成。
test("activity trend scrolls by position without a full-page reload", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const monthKey = (back: number) => {
    const now = new Date();
    const date = new Date(now.getFullYear(), now.getMonth() - back, 15);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  };
  const requestedRanges: string[] = [];
  let release: () => void = () => {};
  let held = new Promise<void>((resolve) => (release = resolve));
  await page.route(isApiPath("/api/activity/earliest-month"), (route) =>
    route.fulfill({ json: { month: monthKey(20) } }),
  );
  await page.route(isApiPath("/api/bank"), async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== "/api/bank") {
      await route.fallback();
      return;
    }
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    requestedRanges.push(`${from}..${to}`);
    // 第一次載入以外的區間先扣住，模擬較慢的回應。
    if (requestedRanges.length > 1) await held;
    const months = [5, 6].map(monthKey).filter((m) => from <= m && m <= to);
    await route.fulfill({
      json: {
        accounts: [
          {
            id: "account-1",
            connectorId: "cathaybk",
            sourceId: "account-source-1",
            institutionName: "測試銀行",
            accountName: "活期帳戶",
            accountType: "checking",
            currency: "TWD",
          },
        ],
        transactions: months.map((month) => ({
          id: `transaction-${month}`,
          connectorId: "cathaybk",
          accountId: "account-1",
          sourceId: `transaction-${month}`,
          postedDate: `${month}-07`,
          amount: -1234,
          currency: "TWD",
          description: `合成交易 ${month}`,
          status: "posted",
          excludedFromCalculation: false,
          classification: {
            categoryId: "other",
            label: "未分類",
            source: "fallback",
          },
        })),
      },
    });
  });

  await page.goto("/#/activity");
  const bars = page.locator("button[aria-busy]");
  await expect(bars).toHaveCount(6);
  await expect(page.locator("button[aria-busy='true']")).toHaveCount(0);
  // 之後只要「載入活動中」出現過就記下來。
  await page.evaluate(() => {
    const flags = window as unknown as { sawFullPageLoading: boolean };
    flags.sawFullPageLoading = false;
    new MutationObserver(() => {
      if (document.body.innerText.includes("載入活動中"))
        flags.sawFullPageLoading = true;
    }).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });

  // 點最左邊：選到 5 個月前，視窗往回 2 個月。
  await bars.nth(0).click();
  await expect(page.locator("button[aria-busy='true']")).toHaveCount(2);
  expect(requestedRanges.at(-1)).toBe(`${monthKey(7)}..${monthKey(2)}`);
  // 新資料還沒回來：選定月份的內容來自上一組資料，立刻可見。
  await expect(
    page
      .getByRole("button", { name: `查看 合成交易 ${monthKey(5)} 活動詳情` })
      .first(),
  ).toBeVisible();
  await expect(bars.nth(2)).toHaveAttribute("aria-pressed", "true");

  release();
  await expect(page.locator("button[aria-busy='true']")).toHaveCount(0);
  // 新滾進來的月份現在有資料，可以點；點第 2 格（6 個月前）再往回 1 個月。
  held = new Promise<void>((resolve) => (release = resolve));
  await bars.nth(1).click();
  expect(requestedRanges.at(-1)).toBe(`${monthKey(8)}..${monthKey(3)}`);
  await expect(
    page
      .getByRole("button", { name: `查看 合成交易 ${monthKey(6)} 活動詳情` })
      .first(),
  ).toBeVisible();
  release();
  await expect(page.locator("button[aria-busy='true']")).toHaveCount(0);

  // 中間兩格不滾動，也不重新載入。
  const requests = requestedRanges.length;
  await bars.nth(3).click();
  await expect(bars.nth(3)).toHaveAttribute("aria-pressed", "true");
  expect(requestedRanges).toHaveLength(requests);

  expect(
    await page.evaluate(
      () =>
        (window as unknown as { sawFullPageLoading: boolean })
          .sawFullPageLoading,
    ),
  ).toBe(false);
});
