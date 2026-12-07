// 日誌遮蔽：讓錯誤日誌在人工確認後可以交給別人或 Coding Agent 分析。
//
// 兩層：
// 1. 已知的機密值（加密金鑰、VAPID 私鑰、API key…）在輸出前逐字替換。
// 2. 常見敏感格式（Bearer token、JWT、Cookie、身分證字號、長數字帳號、Email…）以 pattern 遮蔽。
//
// 這是最後一道防線，不能取代「一開始就不要把機密寫進 log」。上游已遵守後者。

type Pattern = { expression: RegExp; replacement: string };

const PATTERNS: Pattern[] = [
  {
    expression: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: "$1 [REDACTED]",
  },
  {
    expression:
      /\b((?:set-)?cookie|authorization|x-auth-token|cf-access-jwt-assertion)(["']?\s*[:=]\s*["']?)[^\r\n"']+/gi,
    replacement: "$1$2[REDACTED]",
  },
  {
    expression:
      /("?(?:password|passwd|pwd|secret|token|otp|pin|apiKey|api_key|privateKey|private_key|sessionId|session_id|encrypted_config)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}&]+)/gi,
    replacement: '$1"[REDACTED]"',
  },
  // JWT
  {
    expression: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replacement: "[REDACTED_JWT]",
  },
  // 地端 API token
  { expression: /\bast_[A-Za-z0-9_-]{16,}/g, replacement: "[REDACTED_TOKEN]" },
  // 中華民國身分證字號／居留證號
  {
    expression: /\b[A-Z][12A-D89]\d{8}\b/g,
    replacement: "[REDACTED_ID]",
  },
  // Email
  {
    expression: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: "[REDACTED_EMAIL]",
  },
  // 帳號、卡號等 10 位以上的連續數字（允許以空白或連字號分組）
  {
    expression: /(?<![\w.])\d(?:[ -]?\d){9,18}(?![\w.])/g,
    replacement: "[REDACTED_NUMBER]",
  },
  // 長十六進位字串（金鑰、雜湊）
  { expression: /\b[a-f0-9]{40,}\b/gi, replacement: "[REDACTED_HEX]" },
];

// 時間戳記與 UUID 不是機密，先保護起來避免被長數字規則誤傷。
const PROTECTED =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export class Redactor {
  private readonly secrets = new Set<string>();

  /** 登記一個絕對不可以出現在輸出中的值。太短的值會誤傷一般文字，略過。 */
  addSecret(value: string | undefined) {
    const trimmed = value?.trim();
    if (trimmed && trimmed.length >= 8) this.secrets.add(trimmed);
  }

  redact(text: string): string {
    let output = text;
    for (const secret of this.secrets)
      if (output.includes(secret))
        output = output.split(secret).join("[REDACTED_SECRET]");

    const kept: string[] = [];
    output = output.replace(PROTECTED, (match) => {
      kept.push(match);
      return `\u0000${kept.length - 1}\u0000`;
    });
    for (const { expression, replacement } of PATTERNS)
      output = output.replace(expression, replacement);
    // oxlint-disable-next-line no-control-regex
    return output.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => {
      return kept[Number(index)] ?? "";
    });
  }
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) {
    const cause =
      value.cause === undefined ? "" : `\n  cause: ${stringify(value.cause)}`;
    return `${value.stack ?? `${value.name}: ${value.message}`}${cause}`;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

const LEVELS = ["debug", "log", "info", "warn", "error"] as const;

/** 將 console.* 的輸出統一經過遮蔽後寫到 stdout／stderr。 */
export function installRedactedConsole(redactor: Redactor) {
  for (const level of LEVELS) {
    const stream =
      level === "warn" || level === "error" ? process.stderr : process.stdout;
    console[level] = (...values: unknown[]) => {
      const line = redactor.redact(values.map(stringify).join(" "));
      stream.write(
        `${new Date().toISOString()} ${level.toUpperCase()} ${line}\n`,
      );
    };
  }
}
