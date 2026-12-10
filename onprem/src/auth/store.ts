// 地端身分驗證的資料存取：管理員帳號、瀏覽器 session、API token 與登入失敗鎖定。
// 取代 Cloudflare Access。密碼以 scrypt 雜湊；session 與 token 只保存 SHA-256 雜湊，
// 資料庫外洩時無法直接拿來登入。
import type Database from "better-sqlite3";
import {
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

type SqliteDatabase = Database.Database;

export const TOKEN_SCOPES = ["read", "write", "sync"] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

export const API_TOKEN_PREFIX = "ast_";

const SCRYPT = { N: 32_768, r: 8, p: 1, keyLength: 32 } as const;
const SCRYPT_MAX_MEMORY = 128 * SCRYPT.N * SCRYPT.r * 2;

const MAX_LOGIN_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_MS = 15 * 60 * 1000;

export const PASSWORD_MIN_LENGTH = 12;
export const USERNAME_PATTERN = /^[A-Za-z0-9._@-]{3,64}$/;

export function hashPassword(password: string) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keyLength, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT_MAX_MEMORY,
  });
  return [
    "scrypt",
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    salt.toString("base64"),
    hash.toString("base64"),
  ].join("$");
}

export function verifyPassword(password: string, stored: string) {
  const [scheme, n, r, p, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !n || !r || !p || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  let actual: Buffer;
  try {
    actual = scryptSync(
      password,
      Buffer.from(salt, "base64"),
      expected.length,
      {
        N: Number(n),
        r: Number(r),
        p: Number(p),
        maxmem: 128 * Number(n) * Number(r) * 2,
      },
    );
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// 找不到帳號時也做一次等量的雜湊，避免以回應時間探測帳號是否存在。
const DUMMY_HASH = hashPassword(randomBytes(16).toString("hex"));

export function validatePassword(password: string): string | undefined {
  if (password.length < PASSWORD_MIN_LENGTH)
    return `密碼至少需要 ${PASSWORD_MIN_LENGTH} 個字元。`;
  if (password.length > 256) return "密碼過長。";
  return undefined;
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export type User = { id: string; username: string };

export type ApiTokenInfo = {
  id: string;
  name: string;
  prefix: string;
  scopes: TokenScope[];
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
};

export function parseScopes(value: string): TokenScope[] {
  return value
    .split(/[\s,]+/)
    .filter((scope): scope is TokenScope =>
      (TOKEN_SCOPES as readonly string[]).includes(scope),
    );
}

export class AuthStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  // ---- 帳號 ---------------------------------------------------------------

  hasUsers() {
    return (
      this.db.prepare("SELECT 1 FROM auth_users LIMIT 1").get() !== undefined
    );
  }

  createUser(username: string, password: string): User {
    const id = randomUUID();
    const now = this.now();
    this.db
      .prepare(
        "INSERT INTO auth_users (id, username, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, username, hashPassword(password), now, now);
    return { id, username };
  }

  findUser(username: string): User | undefined {
    return this.db
      .prepare("SELECT id, username FROM auth_users WHERE username = ?")
      .get(username) as User | undefined;
  }

  findUserById(id: string): User | undefined {
    return this.db
      .prepare("SELECT id, username FROM auth_users WHERE id = ?")
      .get(id) as User | undefined;
  }

  listUsers(): User[] {
    return this.db
      .prepare("SELECT id, username FROM auth_users ORDER BY created_at")
      .all() as User[];
  }

  /** 變更密碼會登出所有瀏覽器 session。 */
  setPassword(userId: string, password: string) {
    const update = this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE auth_users SET password_hash = ?, updated_at = ? WHERE id = ?",
        )
        .run(hashPassword(password), this.now(), userId);
      this.db
        .prepare("DELETE FROM auth_sessions WHERE user_id = ?")
        .run(userId);
    });
    update();
  }

  checkPassword(username: string, password: string): User | undefined {
    const row = this.db
      .prepare(
        "SELECT id, username, password_hash FROM auth_users WHERE username = ?",
      )
      .get(username) as (User & { password_hash: string }) | undefined;
    const valid = verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
    return row && valid ? { id: row.id, username: row.username } : undefined;
  }

  // ---- 登入失敗鎖定 --------------------------------------------------------

  /** 回傳仍被鎖定的剩餘秒數；未鎖定為 0。 */
  lockedForSeconds(subject: string) {
    const row = this.db
      .prepare("SELECT locked_until FROM auth_login_failures WHERE subject = ?")
      .get(subject) as { locked_until: number | null } | undefined;
    const remaining = (row?.locked_until ?? 0) - this.now();
    return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
  }

  recordLoginFailure(subject: string) {
    const now = this.now();
    const row = this.db
      .prepare(
        "SELECT failures, first_failed_at FROM auth_login_failures WHERE subject = ?",
      )
      .get(subject) as
      { failures: number; first_failed_at: number } | undefined;
    const withinWindow = row && now - row.first_failed_at < FAILURE_WINDOW_MS;
    const failures = withinWindow ? row.failures + 1 : 1;
    this.db
      .prepare(
        `INSERT INTO auth_login_failures (subject, failures, first_failed_at, locked_until)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (subject) DO UPDATE SET
           failures = excluded.failures,
           first_failed_at = excluded.first_failed_at,
           locked_until = excluded.locked_until`,
      )
      .run(
        subject,
        failures,
        withinWindow ? row.first_failed_at : now,
        failures >= MAX_LOGIN_FAILURES ? now + LOCKOUT_MS : null,
      );
  }

  clearLoginFailures(subject: string) {
    this.db
      .prepare("DELETE FROM auth_login_failures WHERE subject = ?")
      .run(subject);
  }

  // ---- 瀏覽器 session ------------------------------------------------------

  createSession(userId: string, ttlMs: number, userAgent?: string) {
    const token = randomBytes(32).toString("base64url");
    const now = this.now();
    this.db
      .prepare(
        "INSERT INTO auth_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        sha256(token),
        userId,
        now,
        now,
        now + ttlMs,
        userAgent?.slice(0, 200) ?? null,
      );
    return token;
  }

  findSession(token: string): User | undefined {
    const now = this.now();
    const hash = sha256(token);
    const row = this.db
      .prepare(
        `SELECT u.id, u.username, s.last_seen_at FROM auth_sessions s
         JOIN auth_users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`,
      )
      .get(hash, now) as (User & { last_seen_at: number }) | undefined;
    if (!row) return undefined;
    if (now - row.last_seen_at > 60_000)
      this.db
        .prepare(
          "UPDATE auth_sessions SET last_seen_at = ? WHERE token_hash = ?",
        )
        .run(now, hash);
    return { id: row.id, username: row.username };
  }

  /** 登出這個使用者的其他瀏覽器，保留目前這一個。 */
  deleteOtherSessions(userId: string, keepToken: string | undefined) {
    return this.db
      .prepare(
        "DELETE FROM auth_sessions WHERE user_id = ? AND token_hash <> ?",
      )
      .run(userId, keepToken ? sha256(keepToken) : "").changes;
  }

  deleteSession(token: string) {
    this.db
      .prepare("DELETE FROM auth_sessions WHERE token_hash = ?")
      .run(sha256(token));
  }

  deleteExpiredSessions() {
    this.db
      .prepare("DELETE FROM auth_sessions WHERE expires_at <= ?")
      .run(this.now());
  }

  // ---- API token（MCP 與腳本使用）------------------------------------------

  createApiToken(
    userId: string,
    name: string,
    scopes: TokenScope[],
    expiresAt: number | null,
  ) {
    const token = `${API_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO auth_api_tokens
           (id, user_id, name, token_hash, token_prefix, scopes, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        userId,
        name.slice(0, 100),
        sha256(token),
        token.slice(0, API_TOKEN_PREFIX.length + 6),
        // 所有 token 都能讀取；read 永遠存在。
        [...new Set<TokenScope>(["read", ...scopes])].join(" "),
        this.now(),
        expiresAt,
      );
    return { id, token };
  }

  findApiToken(
    token: string,
  ): { user: User; tokenId: string; scopes: TokenScope[] } | undefined {
    if (!token.startsWith(API_TOKEN_PREFIX)) return undefined;
    const now = this.now();
    const row = this.db
      .prepare(
        `SELECT t.id AS token_id, t.scopes, t.last_used_at, u.id, u.username
         FROM auth_api_tokens t JOIN auth_users u ON u.id = t.user_id
         WHERE t.token_hash = ? AND t.revoked_at IS NULL
           AND (t.expires_at IS NULL OR t.expires_at > ?)`,
      )
      .get(sha256(token), now) as
      | {
          token_id: string;
          scopes: string;
          last_used_at: number | null;
          id: string;
          username: string;
        }
      | undefined;
    if (!row) return undefined;
    if (now - (row.last_used_at ?? 0) > 60_000)
      this.db
        .prepare("UPDATE auth_api_tokens SET last_used_at = ? WHERE id = ?")
        .run(now, row.token_id);
    return {
      user: { id: row.id, username: row.username },
      tokenId: row.token_id,
      scopes: parseScopes(row.scopes),
    };
  }

  listApiTokens(userId?: string): ApiTokenInfo[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, token_prefix, scopes, created_at, last_used_at, expires_at, revoked_at
         FROM auth_api_tokens ${userId ? "WHERE user_id = ?" : ""}
         ORDER BY created_at DESC`,
      )
      .all(...(userId ? [userId] : [])) as {
      id: string;
      name: string;
      token_prefix: string;
      scopes: string;
      created_at: number;
      last_used_at: number | null;
      expires_at: number | null;
      revoked_at: number | null;
    }[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      prefix: row.token_prefix,
      scopes: parseScopes(row.scopes),
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
    }));
  }

  /** 撤銷這個使用者全部的 API 權杖；回傳撤銷的數量。 */
  revokeAllApiTokens(userId: string) {
    return this.db
      .prepare(
        "UPDATE auth_api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      )
      .run(this.now(), userId).changes;
  }

  revokeApiToken(id: string) {
    return (
      this.db
        .prepare(
          "UPDATE auth_api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        )
        .run(this.now(), id).changes === 1
    );
  }
}
