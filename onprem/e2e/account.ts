/** e2e 專用的測試管理員；只存在於 start-server.mjs 建立的暫存執行個體。 */
export const E2E_ACCOUNT = {
  username: process.env.ALLSET_E2E_USERNAME ?? "e2e-admin",
  password: process.env.ALLSET_E2E_PASSWORD ?? "e2e-only-correct-horse",
};
export const E2E_PORT = Number(process.env.ALLSET_E2E_PORT ?? 18788);
export const E2E_ORIGIN = `http://localhost:${E2E_PORT}`;
export const STORAGE_STATE = "e2e/.state/session.json";
