// e2e 用：在暫存目錄建立一個全新的地端執行個體（含一個測試管理員），然後啟動伺服器。
// 由 playwright.config.ts 的 webServer 呼叫；需要先 `npm run build`（以及前端的 build）。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const onprem = path.resolve(here, "..");
const repo = path.resolve(onprem, "..");
const server = path.join(onprem, "dist", "server.mjs");
const cli = path.join(onprem, "dist", "cli.mjs");
const assets = path.join(repo, "apps", "web", "dist");

for (const [label, target] of [
  ["onprem bundle（npm run build）", server],
  ["前端 build（npm run build -w @taiwan-fin-hub/web）", assets],
])
  if (!existsSync(target)) {
    console.error(`[e2e] 找不到 ${label}：${target}`);
    process.exit(1);
  }

const root = mkdtempSync(path.join(tmpdir(), "allset-e2e-"));
const env = {
  ...process.env,
  HOST: "127.0.0.1",
  PORT: process.env.ALLSET_E2E_PORT ?? "18788",
  ALLSET_DATA_DIR: path.join(root, "data"),
  ALLSET_SECRETS_DIR: path.join(root, "secrets"),
  ALLSET_MIGRATIONS_DIR: path.join(repo, "apps", "worker", "migrations"),
  ALLSET_ASSETS_DIR: assets,
  ALLSET_BROWSER_ENABLED: "false",
  ALLSET_BACKUP_ENABLED: "false",
  ALLSET_SCHEDULER_ENABLED: "false",
};

// 只存在於這個暫存執行個體的測試帳號；與 e2e/account.ts 相同。
const created = spawnSync(
  process.execPath,
  [cli, "admin", "create", process.env.ALLSET_E2E_USERNAME ?? "e2e-admin"],
  {
    env,
    input: `${process.env.ALLSET_E2E_PASSWORD ?? "e2e-only-correct-horse"}\n`,
    encoding: "utf8",
  },
);
if (created.status !== 0) {
  console.error("[e2e] 建立測試管理員失敗：", created.stdout, created.stderr);
  process.exit(1);
}

const child = spawn(process.execPath, [server], { env, stdio: "inherit" });
const cleanUp = () => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // 暫存目錄，清不掉也無妨。
  }
};
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => child.kill("SIGTERM"));
child.on("exit", (code) => {
  cleanUp();
  process.exit(code ?? 0);
});
