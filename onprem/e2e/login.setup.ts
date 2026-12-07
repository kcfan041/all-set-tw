// 以真實的登入頁登入一次，把 session 存起來給其他測試共用。
import { expect, test as setup } from "@playwright/test";
import { E2E_ACCOUNT, STORAGE_STATE } from "./account";

setup("登入並保存 session", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/onprem\/login\?next=/);
  await page.locator("#username").fill(E2E_ACCOUNT.username);
  await page.locator("#password").fill(E2E_ACCOUNT.password);
  await page.getByRole("button", { name: "登入" }).click();
  await expect(page).not.toHaveURL(/\/onprem\//);
  await expect(page.getByText("總覽").first()).toBeVisible();
  await page.context().storageState({ path: STORAGE_STATE });
});
