// 地端部署的設定：全部來自環境變數（或對應的 *_FILE，供 Docker secrets 使用）。
import { isValidTimeZone } from "./platform/timezone";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AiConfig, AiProvider } from "./ai/binding";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export type Environment = Record<string, string | undefined>;

export type OnPremConfig = {
  dataDirectory: string;
  secretsDirectory: string;
  appDatabaseFile: string;
  platformDatabaseFile: string;
  backupDirectory: string;
  migrationsDirectory: string;
  assetsDirectory: string;
  host: string;
  port: number;
  /** 對外網址（含 scheme）。設定後用於判斷 Cookie Secure 與允許的 Host。 */
  publicUrl?: URL;
  /** 允許的 Host 標頭（小寫，不含 port）。預設只有 loopback。 */
  allowedHosts: Set<string>;
  /** 只有在可信任的反向代理後方才可啟用：採用 X-Forwarded-Proto／X-Forwarded-For。 */
  trustProxy: boolean;
  sessionTtlMs: number;
  mcpEnabled: boolean;
  /** MCP 的內建 OAuth 2.1 授權伺服器。 */
  mcpOAuthEnabled: boolean;
  /** 允許從 loopback 以外的主機名稱使用 MCP（含 OAuth）。預設關閉。 */
  mcpRemoteEnabled: boolean;
  /** 額外視為本機的連線來源位址（ALLSET_MCP_LOCAL_PEERS，逗號分隔）。 */
  mcpLocalPeers: string[];
  demoMode: boolean;
  timezone: string;
  scheduler: { enabled: boolean; intervalMinutes: number };
  backup: { enabled: boolean; hour: number; retentionDays: number };
  browser: {
    enabled: boolean;
    executablePath: string;
    maxSessions: number;
    sandbox: boolean;
    headless: boolean;
    proxyServer?: string;
    extraArgs: string[];
  };
  ai: AiConfig;
  vapidSubject?: string;
  shutdownGraceMs: number;
};

/** 讀取 NAME，或 NAME_FILE 指向的檔案內容（Docker secrets）。 */
export function readSecretVariable(
  env: Environment,
  name: string,
): string | undefined {
  const file = env[`${name}_FILE`]?.trim();
  if (file) {
    if (!existsSync(file))
      throw new ConfigError(`${name}_FILE points to a missing file: ${file}`);
    const value = readFileSync(file, "utf8").trim();
    if (!value) throw new ConfigError(`${name}_FILE is empty: ${file}`);
    return value;
  }
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function bool(env: Environment, name: string, fallback: boolean) {
  const value = env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new ConfigError(`${name} must be true or false.`);
}

function integer(
  env: Environment,
  name: string,
  fallback: number,
  range: { min: number; max: number },
) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < range.min || value > range.max)
    throw new ConfigError(
      `${name} must be an integer between ${range.min} and ${range.max}.`,
    );
  return value;
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

function aiConfig(env: Environment): AiConfig {
  const raw = (env.AI_PROVIDER ?? "disabled").trim().toLowerCase();
  // Ollama 走它的 OpenAI-compatible 端點，只差預設網址。
  const provider: AiProvider | "ollama" =
    raw === "ollama" || raw === "openai" || raw === "cloudflare"
      ? raw
      : raw === "disabled" || raw === ""
        ? "disabled"
        : (() => {
            throw new ConfigError(
              "AI_PROVIDER must be disabled, openai, ollama or cloudflare.",
            );
          })();
  const baseUrl =
    env.AI_BASE_URL?.trim() ||
    (provider === "ollama" ? "http://ollama:11434/v1" : undefined);
  if (provider === "openai" && !baseUrl)
    throw new ConfigError("AI_PROVIDER=openai requires AI_BASE_URL.");
  const maxTokensParameter = env.AI_MAX_TOKENS_PARAMETER?.trim();
  if (
    maxTokensParameter &&
    maxTokensParameter !== "max_tokens" &&
    maxTokensParameter !== "max_completion_tokens"
  )
    throw new ConfigError(
      "AI_MAX_TOKENS_PARAMETER must be max_tokens or max_completion_tokens.",
    );
  return {
    provider: provider === "ollama" ? "openai" : provider,
    baseUrl,
    apiKey: readSecretVariable(env, "AI_API_KEY"),
    visionModel: env.AI_VISION_MODEL?.trim() || undefined,
    classificationModel: env.AI_CLASSIFICATION_MODEL?.trim() || undefined,
    timeoutMs: integer(env, "AI_TIMEOUT_MS", 60_000, {
      min: 1_000,
      max: 600_000,
    }),
    allowFinancialData: bool(env, "AI_ALLOW_FINANCIAL_DATA", false),
    captchaEnabled: bool(env, "AI_CAPTCHA_ENABLED", true),
    maxTokensParameter:
      (maxTokensParameter as AiConfig["maxTokensParameter"]) ?? "max_tokens",
    cloudflareAccountId: env.AI_CLOUDFLARE_ACCOUNT_ID?.trim() || undefined,
  };
}

/**
 * 使用者的時區：只用於明確指定 timeZone 的計算（每日備份時間）。
 * 行程本身一律跑在 UTC，見 platform/timezone.ts。舊版以 TZ 設定，仍然接受。
 */
function timezone(env: Environment) {
  for (const value of [env.ALLSET_TIMEZONE, env.TZ]) {
    const name = value?.trim();
    if (name && isValidTimeZone(name)) return name;
  }
  return "Asia/Taipei";
}

export function loadConfig(
  env: Environment = process.env,
  defaults: { bundleDirectory?: string } = {},
): OnPremConfig {
  const dataDirectory = path.resolve(env.ALLSET_DATA_DIR?.trim() || "./data");
  const secretsDirectory = path.resolve(
    env.ALLSET_SECRETS_DIR?.trim() || "./secrets",
  );
  if (dataDirectory === secretsDirectory)
    throw new ConfigError(
      "ALLSET_DATA_DIR and ALLSET_SECRETS_DIR must be different directories: the encryption key must not live next to the database.",
    );
  const bundleDirectory = defaults.bundleDirectory ?? process.cwd();

  let publicUrl: URL | undefined;
  const rawPublicUrl = env.ALLSET_PUBLIC_URL?.trim();
  if (rawPublicUrl) {
    try {
      publicUrl = new URL(rawPublicUrl);
    } catch {
      throw new ConfigError("ALLSET_PUBLIC_URL must be an absolute URL.");
    }
    if (publicUrl.protocol !== "https:" && publicUrl.protocol !== "http:")
      throw new ConfigError("ALLSET_PUBLIC_URL must use http or https.");
  }

  const allowedHosts = new Set(LOOPBACK_HOSTS);
  if (publicUrl) allowedHosts.add(publicUrl.hostname.toLowerCase());
  for (const host of (env.ALLSET_ALLOWED_HOSTS ?? "").split(/[\s,]+/)) {
    const value = host.trim().toLowerCase();
    if (value) allowedHosts.add(value);
  }

  return {
    dataDirectory,
    secretsDirectory,
    appDatabaseFile: path.join(dataDirectory, "app.sqlite"),
    platformDatabaseFile: path.join(dataDirectory, "platform.sqlite"),
    backupDirectory: path.resolve(
      env.ALLSET_BACKUP_DIR?.trim() || path.join(dataDirectory, "backups"),
    ),
    migrationsDirectory: path.resolve(
      env.ALLSET_MIGRATIONS_DIR?.trim() ||
        path.join(bundleDirectory, "migrations"),
    ),
    assetsDirectory: path.resolve(
      env.ALLSET_ASSETS_DIR?.trim() || path.join(bundleDirectory, "web"),
    ),
    host: env.HOST?.trim() || "127.0.0.1",
    port: integer(env, "PORT", 8787, { min: 1, max: 65_535 }),
    publicUrl,
    allowedHosts,
    trustProxy: bool(env, "ALLSET_TRUST_PROXY", false),
    sessionTtlMs:
      integer(env, "ALLSET_SESSION_TTL_HOURS", 24 * 14, {
        min: 1,
        max: 24 * 90,
      }) *
      60 *
      60 *
      1000,
    mcpEnabled: bool(env, "ALLSET_MCP_ENABLED", true),
    mcpOAuthEnabled: bool(env, "ALLSET_MCP_OAUTH_ENABLED", true),
    mcpRemoteEnabled: bool(env, "ALLSET_MCP_REMOTE_ENABLED", false),
    mcpLocalPeers: (env.ALLSET_MCP_LOCAL_PEERS ?? "")
      .split(",")
      .map((peer) => peer.trim())
      .filter(Boolean),
    demoMode: bool(env, "DEMO_MODE", false),
    timezone: timezone(env),
    scheduler: {
      enabled: bool(env, "ALLSET_SCHEDULER_ENABLED", true),
      intervalMinutes: integer(env, "ALLSET_SCHEDULER_INTERVAL_MINUTES", 10, {
        min: 1,
        max: 60,
      }),
    },
    backup: {
      enabled: bool(env, "ALLSET_BACKUP_ENABLED", true),
      hour: integer(env, "ALLSET_BACKUP_HOUR", 4, { min: 0, max: 23 }),
      retentionDays: integer(env, "ALLSET_BACKUP_RETENTION_DAYS", 7, {
        min: 1,
        max: 365,
      }),
    },
    browser: {
      enabled: bool(env, "ALLSET_BROWSER_ENABLED", true),
      executablePath:
        env.ALLSET_BROWSER_EXECUTABLE?.trim() || "/usr/bin/chromium",
      maxSessions: integer(env, "ALLSET_BROWSER_MAX_SESSIONS", 2, {
        min: 1,
        max: 8,
      }),
      sandbox: bool(env, "ALLSET_BROWSER_SANDBOX", true),
      headless: bool(env, "ALLSET_BROWSER_HEADLESS", true),
      proxyServer: env.ALLSET_BROWSER_PROXY?.trim() || undefined,
      extraArgs: (env.ALLSET_BROWSER_EXTRA_ARGS ?? "")
        .split(/\s+/)
        .filter(Boolean),
    },
    ai: aiConfig(env),
    vapidSubject: env.VAPID_SUBJECT?.trim() || undefined,
    shutdownGraceMs:
      integer(env, "ALLSET_SHUTDOWN_GRACE_SECONDS", 25, { min: 1, max: 600 }) *
      1000,
  };
}
