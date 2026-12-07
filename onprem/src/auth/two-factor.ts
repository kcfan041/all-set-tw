// 登入雙重驗證：TOTP（RFC 6238，與 Google Authenticator、1Password、Aegis 等相容）
// 加上一次性備援碼。完全在地端運算，不依賴任何外部服務。
//
// - TOTP 密鑰以加密金鑰衍生出的子金鑰（HKDF）做 AES-256-GCM 加密後才存入資料庫：
//   只拿到資料庫備份的人無法算出驗證碼。
// - 備援碼只保存 SHA-256，每組只能使用一次。
// - 同一個時間步的驗證碼只接受一次（防重放）；容許前後各一個時間步的時鐘誤差。
import type Database from "better-sqlite3";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

type SqliteDatabase = Database.Database;

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const BACKUP_CODE_COUNT = 10;
const TOTP_WINDOW = 1;
const SECRET_BYTES = 20;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array) {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    // 只保留尚未輸出的位元，避免超出 32 位元整數。
    value &= (1 << bits) - 1;
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(text: string) {
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const character of clean) {
    const index = BASE32.indexOf(character);
    if (index === -1) throw new Error("Invalid base32 character.");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(bytes);
}

/** RFC 4226 HOTP，以時間步為計數器。 */
export function totpCode(secret: Uint8Array, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", secret).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    (digest[offset + 1]! << 16) |
    (digest[offset + 2]! << 8) |
    digest[offset + 3]!;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

export function currentStep(now: number) {
  return Math.floor(now / 1000 / TOTP_PERIOD_SECONDS);
}

function equalText(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 回傳符合的時間步；必須比上次接受的時間步新。 */
export function matchTotp(
  secret: Uint8Array,
  code: string,
  now: number,
  lastStep: number | null,
) {
  if (!/^\d{6}$/.test(code)) return undefined;
  const step = currentStep(now);
  let matched: number | undefined;
  // 不提早結束，避免以回應時間洩漏哪一個時間步符合。
  for (let offset = -TOTP_WINDOW; offset <= TOTP_WINDOW; offset += 1) {
    const candidate = step + offset;
    if (equalText(totpCode(secret, candidate), code) && matched === undefined)
      matched = candidate;
  }
  if (matched === undefined) return undefined;
  return lastStep !== null && matched <= lastStep ? undefined : matched;
}

export function otpauthUri(input: {
  secret: string;
  account: string;
  issuer: string;
}) {
  const label = `${encodeURIComponent(input.issuer)}:${encodeURIComponent(input.account)}`;
  const parameters = new URLSearchParams({
    secret: input.secret,
    issuer: input.issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${parameters}`;
}

// ---- 密鑰加密 ---------------------------------------------------------------

export type SecretBox = {
  seal: (plaintext: Uint8Array) => string;
  open: (sealed: string) => Buffer;
};

/** 由連線設定的加密金鑰衍生出專用的子金鑰，不直接重複使用同一把金鑰。 */
export function createSecretBox(encryptionKey: string): SecretBox {
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(encryptionKey, "utf8"),
      Buffer.alloc(0),
      "all-set-onprem/totp-secret/v1",
      32,
    ),
  );
  return {
    seal(plaintext) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return [
        "v1",
        iv.toString("base64url"),
        cipher.getAuthTag().toString("base64url"),
        body.toString("base64url"),
      ].join(".");
    },
    open(sealed) {
      const [version, iv, tag, body] = sealed.split(".");
      if (version !== "v1" || !iv || !tag || !body)
        throw new Error("Unsupported sealed secret format.");
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        Buffer.from(iv, "base64url"),
      );
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([
        decipher.update(Buffer.from(body, "base64url")),
        decipher.final(),
      ]);
    },
  };
}

// ---- 備援碼 -----------------------------------------------------------------

function normalizeBackupCode(value: string) {
  return value.toUpperCase().replace(/[^A-Z2-7]/g, "");
}

function hashBackupCode(value: string) {
  return createHash("sha256")
    .update(`backup:${normalizeBackupCode(value)}`)
    .digest("hex");
}

function newBackupCode() {
  // 50 位元的亂數，以 base32 顯示成 XXXXX-XXXXX。
  const text = base32Encode(randomBytes(7)).slice(0, 10);
  return `${text.slice(0, 5)}-${text.slice(5)}`;
}

// ---- 資料存取 ---------------------------------------------------------------

export type TwoFactorMethod = "totp" | "backup";

export class TwoFactorStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly box: SecretBox,
    private readonly now: () => number = Date.now,
  ) {}

  private row(userId: string) {
    return this.db
      .prepare(
        "SELECT secret_encrypted, enabled_at, last_step FROM auth_totp WHERE user_id = ?",
      )
      .get(userId) as
      | {
          secret_encrypted: string;
          enabled_at: number | null;
          last_step: number | null;
        }
      | undefined;
  }

  isEnabled(userId: string) {
    return (this.row(userId)?.enabled_at ?? null) !== null;
  }

  /** 產生新的密鑰（尚未生效）。已啟用時不可重新設定，必須先停用。 */
  beginEnrollment(userId: string) {
    if (this.isEnabled(userId))
      throw new Error("Two-factor authentication is already enabled.");
    const secret = randomBytes(SECRET_BYTES);
    this.db
      .prepare(
        `INSERT INTO auth_totp (user_id, secret_encrypted, created_at, enabled_at, last_step)
         VALUES (?, ?, ?, NULL, NULL)
         ON CONFLICT (user_id) DO UPDATE SET
           secret_encrypted = excluded.secret_encrypted,
           created_at = excluded.created_at,
           enabled_at = NULL,
           last_step = NULL`,
      )
      .run(userId, this.box.seal(secret), this.now());
    return base32Encode(secret);
  }

  /** 尚未確認的密鑰，供設定頁再次顯示。 */
  pendingSecret(userId: string) {
    const row = this.row(userId);
    if (!row || row.enabled_at !== null) return undefined;
    try {
      return base32Encode(this.box.open(row.secret_encrypted));
    } catch {
      return undefined;
    }
  }

  /** 以驗證器產生的第一組驗證碼確認設定；成功後回傳一次性備援碼。 */
  confirmEnrollment(userId: string, code: string): string[] | undefined {
    const row = this.row(userId);
    if (!row || row.enabled_at !== null) return undefined;
    let secret: Buffer;
    try {
      secret = this.box.open(row.secret_encrypted);
    } catch {
      return undefined;
    }
    const step = matchTotp(secret, code.trim(), this.now(), null);
    if (step === undefined) return undefined;
    const enable = this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE auth_totp SET enabled_at = ?, last_step = ? WHERE user_id = ?",
        )
        .run(this.now(), step, userId);
      return this.replaceBackupCodes(userId);
    });
    return enable();
  }

  private replaceBackupCodes(userId: string) {
    this.db
      .prepare("DELETE FROM auth_backup_codes WHERE user_id = ?")
      .run(userId);
    const insert = this.db.prepare(
      "INSERT INTO auth_backup_codes (code_hash, user_id, created_at) VALUES (?, ?, ?)",
    );
    const codes: string[] = [];
    while (codes.length < BACKUP_CODE_COUNT) {
      const code = newBackupCode();
      if (codes.includes(code)) continue;
      insert.run(hashBackupCode(code), userId, this.now());
      codes.push(code);
    }
    return codes;
  }

  regenerateBackupCodes(userId: string) {
    if (!this.isEnabled(userId)) return undefined;
    return this.db.transaction(() => this.replaceBackupCodes(userId))();
  }

  remainingBackupCodes(userId: string) {
    return (
      this.db
        .prepare(
          "SELECT COUNT(*) AS c FROM auth_backup_codes WHERE user_id = ? AND used_at IS NULL",
        )
        .get(userId) as { c: number }
    ).c;
  }

  /** 驗證 TOTP 驗證碼或備援碼。兩者都只能使用一次。 */
  verify(userId: string, input: string): TwoFactorMethod | undefined {
    const row = this.row(userId);
    if (!row || row.enabled_at === null) return undefined;
    const value = input.trim();

    if (/^\d{6}$/.test(value)) {
      let secret: Buffer;
      try {
        secret = this.box.open(row.secret_encrypted);
      } catch {
        // 加密金鑰換過（金鑰遺失流程）：密鑰無法解開，需以 CLI 停用後重新設定。
        return undefined;
      }
      const step = matchTotp(secret, value, this.now(), row.last_step);
      if (step === undefined) return undefined;
      // 條件式更新：兩個同時送出的相同驗證碼只有一個會成功。
      const updated = this.db
        .prepare(
          "UPDATE auth_totp SET last_step = ? WHERE user_id = ? AND (last_step IS NULL OR last_step < ?)",
        )
        .run(step, userId, step);
      return updated.changes === 1 ? "totp" : undefined;
    }

    if (normalizeBackupCode(value).length !== 10) return undefined;
    const used = this.db
      .prepare(
        "UPDATE auth_backup_codes SET used_at = ? WHERE code_hash = ? AND user_id = ? AND used_at IS NULL",
      )
      .run(this.now(), hashBackupCode(value), userId);
    return used.changes === 1 ? "backup" : undefined;
  }

  disable(userId: string) {
    const remove = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM auth_backup_codes WHERE user_id = ?")
        .run(userId);
      return (
        this.db.prepare("DELETE FROM auth_totp WHERE user_id = ?").run(userId)
          .changes === 1
      );
    });
    return remove();
  }
}

// ---- 密碼已通過、等待第二步驟的短效狀態 ---------------------------------------

const PENDING_TTL_MS = 5 * 60 * 1000;

/** 金鑰每次啟動隨機產生；重啟後未完成的登入需要重新輸入密碼。 */
export class PendingLoginAuthority {
  private readonly key = randomBytes(32);

  constructor(private readonly now: () => number = Date.now) {}

  private sign(payload: string) {
    return createHmac("sha256", this.key).update(payload).digest("base64url");
  }

  issue(input: { userId: string; next: string }) {
    const payload = Buffer.from(
      JSON.stringify({ ...input, exp: this.now() + PENDING_TTL_MS }),
    ).toString("base64url");
    return `${payload}.${this.sign(payload)}`;
  }

  read(token: string | undefined) {
    if (!token) return undefined;
    const [payload, signature, ...rest] = token.split(".");
    if (!payload || !signature || rest.length > 0) return undefined;
    if (!equalText(this.sign(payload), signature)) return undefined;
    try {
      const parsed = JSON.parse(
        Buffer.from(payload, "base64url").toString("utf8"),
      ) as { userId: string; next: string; exp: number };
      return typeof parsed.exp === "number" && parsed.exp > this.now()
        ? { userId: parsed.userId, next: parsed.next }
        : undefined;
    } catch {
      return undefined;
    }
  }
}

export const PENDING_LOGIN_TTL_SECONDS = Math.floor(PENDING_TTL_MS / 1000);
