// ALL SET 地端伺服器的進入點。
import { serve } from "@hono/node-server";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig } from "./config";
import { MigrationError } from "./d1/migrations";
import { installRedactedConsole, Redactor } from "./logging/redact";
import { createRuntime, PendingMigrationsError } from "./runtime";
import { EncryptionKeyMissingError } from "./secrets";

declare const __ONPREM_BUILD_INFO__: Record<string, unknown> | undefined;

const build =
  typeof __ONPREM_BUILD_INFO__ === "undefined" ? {} : __ONPREM_BUILD_INFO__;

function isTruthy(value: string | undefined, fallback: boolean) {
  if (!value?.trim()) return fallback;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

async function main() {
  const redactor = new Redactor();
  installRedactedConsole(redactor);

  const bundleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const config = loadConfig(process.env, { bundleDirectory });
  // 上游以明確的 UTC+8 計算台灣日期；TZ 只影響排程備份時間與系統函式。
  process.env.TZ = config.timezone;

  const runtime = await createRuntime(config, {
    redactor,
    autoMigrate: isTruthy(process.env.ALLSET_AUTO_MIGRATE, true),
    build,
  });

  const server = serve({
    fetch: (request: Request, env: unknown) =>
      runtime.handler(request, {
        remoteAddress: (env as { incoming?: IncomingMessage } | undefined)
          ?.incoming?.socket?.remoteAddress,
      }),
    hostname: config.host,
    port: config.port,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });

  runtime.startBackground();

  console.info(
    JSON.stringify({
      event: "onprem_started",
      listen: `${config.host}:${config.port}`,
      build: {
        ...build,
        commit:
          typeof build.commit === "string"
            ? build.commit.slice(0, 12)
            : undefined,
      },
      ai: config.ai.provider,
      aiFinancialData: config.ai.allowFinancialData,
      browser: config.browser.enabled,
      browserSandbox: config.browser.sandbox,
      scheduler: config.scheduler.enabled,
      mcp: config.mcpEnabled,
      encryptionKeySource: runtime.encryptionKeySource,
    }),
  );
  if (config.browser.enabled && !config.browser.sandbox)
    console.warn(
      "[onprem] Chromium sandbox 已被停用（ALLSET_BROWSER_SANDBOX=false）。建議改用 compose.yaml 內附的 seccomp 設定並重新啟用。",
    );

  const setupToken = runtime.issueSetupTokenIfNeeded();
  if (setupToken) {
    // 直接寫到 stdout：這一行是給操作者看的，不經過日誌遮蔽。
    process.stdout.write(
      [
        "",
        "================================================================",
        " ALL SET 首次設定",
        ` 請開啟 http://localhost:${config.port}/onprem/setup 建立管理員帳號。`,
        ` 設定權杖：${setupToken}`,
        " （建立帳號後即失效；重新啟動會產生新的權杖）",
        "================================================================",
        "",
      ].join("\n"),
    );
  }

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.info(JSON.stringify({ event: "onprem_stopping", signal }));
    const force = setTimeout(() => {
      console.error("[onprem] graceful shutdown timed out; exiting.");
      process.exit(1);
    }, config.shutdownGraceMs + 20_000);
    force.unref();
    void (async () => {
      // 先停止接收新連線，再等背景工作收尾。
      server.close();
      (
        server as { closeIdleConnections?: () => void }
      ).closeIdleConnections?.();
      await runtime.stop();
      console.info(JSON.stringify({ event: "onprem_stopped" }));
      process.exit(0);
    })().catch((error: unknown) => {
      console.error("[onprem] shutdown failed:", error);
      process.exit(1);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  process.on("unhandledRejection", (reason) => {
    console.error("[onprem] unhandled rejection:", reason);
  });
  process.on("uncaughtException", (error) => {
    console.error("[onprem] uncaught exception:", error);
    shutdown("uncaughtException");
  });
}

main().catch((error: unknown) => {
  // 這些是操作者需要直接看到的設定問題，訊息本身不含機密。
  if (
    error instanceof ConfigError ||
    error instanceof EncryptionKeyMissingError ||
    error instanceof PendingMigrationsError ||
    error instanceof MigrationError
  ) {
    process.stderr.write(`\n[ALL SET] 無法啟動：\n${error.message}\n\n`);
  } else {
    console.error("[onprem] failed to start:", error);
  }
  process.exit(1);
});
