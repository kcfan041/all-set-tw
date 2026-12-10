// MCP OAuth 2.1 授權伺服器的資料存取：動態註冊的用戶端、授權碼、grant 與 token。
//
// - 授權碼、access token、refresh token、client secret 都只保存 SHA-256，資料庫外洩時無法直接使用。
// - 授權碼只能使用一次，60 秒到期；重複使用會撤銷由它發出的整個 grant。
// - refresh token 每次使用就換新（rotation）；舊的再被拿來用，視為外洩，撤銷整個 grant。
// - 使用者撤銷某個應用程式時，它的所有 token 立即失效。
import type Database from "better-sqlite3";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { parseScopes, type TokenScope, type User } from "./store";

type SqliteDatabase = Database.Database;

export const ACCESS_TOKEN_PREFIX = "aso_";
export const REFRESH_TOKEN_PREFIX = "asr_";

export const AUTHORIZATION_CODE_TTL_MS = 60_000;
export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_CLIENTS = 100;

export type ClientAuthMethod =
  "none" | "client_secret_post" | "client_secret_basic";

export type OAuthClient = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  authMethod: ClientAuthMethod;
  createdAt: number;
};

export type OAuthGrantInfo = {
  id: string;
  clientId: string;
  clientName: string;
  scopes: TokenScope[];
  resource: string;
  createdAt: number;
  lastUsedAt: number | null;
};

export type IssuedTokens = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scopes: TokenScope[];
};

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function sameHash(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function withRead(scopes: readonly TokenScope[]): TokenScope[] {
  return [...new Set<TokenScope>(["read", ...scopes])];
}

export class OAuthStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  // ---- 用戶端（Dynamic Client Registration）---------------------------------

  registerClient(input: {
    clientName: string;
    redirectUris: string[];
    authMethod: ClientAuthMethod;
  }): { client: OAuthClient; clientSecret?: string } {
    this.pruneClients();
    const clientId = `asc_${randomBytes(16).toString("base64url")}`;
    const clientSecret =
      input.authMethod === "none"
        ? undefined
        : randomBytes(32).toString("base64url");
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO oauth_clients
           (client_id, client_name, redirect_uris, auth_method, secret_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        clientId,
        input.clientName,
        JSON.stringify(input.redirectUris),
        input.authMethod,
        clientSecret ? sha256(clientSecret) : null,
        now,
      );
    return {
      client: {
        clientId,
        clientName: input.clientName,
        redirectUris: input.redirectUris,
        authMethod: input.authMethod,
        createdAt: now,
      },
      clientSecret,
    };
  }

  /** 註冊不需要驗證，所以限制總數：滿了就先刪掉沒有任何有效授權的舊用戶端。 */
  private pruneClients() {
    const count = (
      this.db.prepare("SELECT COUNT(*) AS c FROM oauth_clients").get() as {
        c: number;
      }
    ).c;
    if (count < MAX_CLIENTS) return;
    this.db
      .prepare(
        `DELETE FROM oauth_clients WHERE client_id IN (
           SELECT c.client_id FROM oauth_clients c
           WHERE NOT EXISTS (
             SELECT 1 FROM oauth_grants g
             WHERE g.client_id = c.client_id AND g.revoked_at IS NULL)
           ORDER BY c.created_at LIMIT ?)`,
      )
      .run(Math.max(1, count - MAX_CLIENTS + 1));
    const remaining = (
      this.db.prepare("SELECT COUNT(*) AS c FROM oauth_clients").get() as {
        c: number;
      }
    ).c;
    if (remaining >= MAX_CLIENTS) throw new OAuthRegistrationLimitError();
  }

  findClient(clientId: string): OAuthClient | undefined {
    const row = this.db
      .prepare(
        "SELECT client_id, client_name, redirect_uris, auth_method, created_at FROM oauth_clients WHERE client_id = ?",
      )
      .get(clientId) as
      | {
          client_id: string;
          client_name: string;
          redirect_uris: string;
          auth_method: ClientAuthMethod;
          created_at: number;
        }
      | undefined;
    return row
      ? {
          clientId: row.client_id,
          clientName: row.client_name,
          redirectUris: JSON.parse(row.redirect_uris) as string[],
          authMethod: row.auth_method,
          createdAt: row.created_at,
        }
      : undefined;
  }

  verifyClientSecret(clientId: string, secret: string | undefined) {
    const row = this.db
      .prepare("SELECT secret_hash FROM oauth_clients WHERE client_id = ?")
      .get(clientId) as { secret_hash: string | null } | undefined;
    if (!row?.secret_hash || !secret) return false;
    return sameHash(sha256(secret), row.secret_hash);
  }

  // ---- 授權碼 ---------------------------------------------------------------

  createAuthorizationCode(input: {
    clientId: string;
    userId: string;
    redirectUri: string;
    scopes: TokenScope[];
    resource: string;
    codeChallenge: string;
  }) {
    const code = randomBytes(32).toString("base64url");
    this.db
      .prepare(
        `INSERT INTO oauth_codes
           (code_hash, client_id, user_id, redirect_uri, scopes, resource, code_challenge, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sha256(code),
        input.clientId,
        input.userId,
        input.redirectUri,
        withRead(input.scopes).join(" "),
        input.resource,
        input.codeChallenge,
        this.now() + AUTHORIZATION_CODE_TTL_MS,
      );
    return code;
  }

  /**
   * 兌換授權碼。任何一項不符都回傳 undefined；授權碼被重複使用時，
   * 連同第一次兌換發出的 token 一起撤銷。
   */
  redeemAuthorizationCode(input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource?: string;
  }): IssuedTokens | undefined {
    const hash = sha256(input.code);
    const now = this.now();
    const redeem = this.db.transaction((): IssuedTokens | undefined => {
      const row = this.db
        .prepare(
          `SELECT client_id, user_id, redirect_uri, scopes, resource, code_challenge, expires_at, used_at
           FROM oauth_codes WHERE code_hash = ?`,
        )
        .get(hash) as
        | {
            client_id: string;
            user_id: string;
            redirect_uri: string;
            scopes: string;
            resource: string;
            code_challenge: string;
            expires_at: number;
            used_at: number | null;
          }
        | undefined;
      if (!row) return undefined;
      if (row.used_at !== null) {
        // 第一次兌換時把 grant id 記在 used 欄位旁的對應表：以 code_hash 當作 grant id。
        this.revokeGrant(hash);
        return undefined;
      }
      if (row.client_id !== input.clientId || row.expires_at <= now)
        return undefined;
      if (row.redirect_uri !== input.redirectUri) return undefined;
      if (input.resource !== undefined && input.resource !== row.resource)
        return undefined;
      const challenge = createHash("sha256")
        .update(input.codeVerifier)
        .digest("base64url");
      if (!sameHash(challenge, row.code_challenge)) return undefined;

      this.db
        .prepare("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?")
        .run(now, hash);
      const scopes = parseScopes(row.scopes);
      // grant id 取授權碼的雜湊：之後偵測到授權碼重複使用時可以找到並撤銷它。
      this.db
        .prepare(
          `INSERT INTO oauth_grants (id, client_id, user_id, scopes, resource, created_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          hash,
          row.client_id,
          row.user_id,
          row.scopes,
          row.resource,
          now,
          now,
        );
      this.db
        .prepare(
          "UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?",
        )
        .run(now, row.client_id);
      return this.issueTokens(hash, scopes);
    });
    return redeem.immediate();
  }

  private issueTokens(grantId: string, scopes: TokenScope[]): IssuedTokens {
    const now = this.now();
    const accessToken = `${ACCESS_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const refreshToken = `${REFRESH_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const insert = this.db.prepare(
      "INSERT INTO oauth_tokens (token_hash, grant_id, kind, scopes, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const value = scopes.join(" ");
    insert.run(
      sha256(accessToken),
      grantId,
      "access",
      value,
      now,
      now + ACCESS_TOKEN_TTL_MS,
    );
    insert.run(
      sha256(refreshToken),
      grantId,
      "refresh",
      value,
      now,
      now + REFRESH_TOKEN_TTL_MS,
    );
    return {
      accessToken,
      refreshToken,
      expiresIn: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      scopes,
    };
  }

  // ---- Refresh --------------------------------------------------------------

  /** 以 refresh token 換新的一組 token；可以要求縮小 scope，不能放大。 */
  refresh(input: {
    refreshToken: string;
    clientId: string;
    scopes?: TokenScope[];
  }): IssuedTokens | undefined {
    if (!input.refreshToken.startsWith(REFRESH_TOKEN_PREFIX)) return undefined;
    const hash = sha256(input.refreshToken);
    const now = this.now();
    const rotate = this.db.transaction((): IssuedTokens | undefined => {
      const row = this.db
        .prepare(
          `SELECT t.grant_id, t.scopes, t.expires_at, t.used_at, g.client_id, g.revoked_at
           FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
           WHERE t.token_hash = ? AND t.kind = 'refresh'`,
        )
        .get(hash) as
        | {
            grant_id: string;
            scopes: string;
            expires_at: number;
            used_at: number | null;
            client_id: string;
            revoked_at: number | null;
          }
        | undefined;
      if (!row || row.client_id !== input.clientId) return undefined;
      if (row.used_at !== null) {
        // 已經換過的 refresh token 再次出現：可能被竊取，整個 grant 作廢。
        this.revokeGrant(row.grant_id);
        return undefined;
      }
      if (row.revoked_at !== null || row.expires_at <= now) return undefined;
      const granted = parseScopes(row.scopes);
      const scopes = input.scopes
        ? withRead(input.scopes.filter((scope) => granted.includes(scope)))
        : granted;
      this.db
        .prepare("UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?")
        .run(now, hash);
      // 舊的 access token 隨之失效。
      this.db
        .prepare(
          "DELETE FROM oauth_tokens WHERE grant_id = ? AND kind = 'access'",
        )
        .run(row.grant_id);
      this.db
        .prepare("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?")
        .run(now, row.grant_id);
      return this.issueTokens(row.grant_id, scopes);
    });
    return rotate.immediate();
  }

  // ---- 驗證 access token -----------------------------------------------------

  findAccessToken(
    token: string,
  ):
    | { user: User; scopes: TokenScope[]; resource: string; grantId: string }
    | undefined {
    if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return undefined;
    const now = this.now();
    const row = this.db
      .prepare(
        `SELECT t.scopes, g.id AS grant_id, g.resource, g.last_used_at, u.id, u.username
         FROM oauth_tokens t
         JOIN oauth_grants g ON g.id = t.grant_id
         JOIN auth_users u ON u.id = g.user_id
         WHERE t.token_hash = ? AND t.kind = 'access'
           AND t.expires_at > ? AND g.revoked_at IS NULL`,
      )
      .get(sha256(token), now) as
      | {
          scopes: string;
          grant_id: string;
          resource: string;
          last_used_at: number | null;
          id: string;
          username: string;
        }
      | undefined;
    if (!row) return undefined;
    if (now - (row.last_used_at ?? 0) > 60_000)
      this.db
        .prepare("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?")
        .run(now, row.grant_id);
    return {
      user: { id: row.id, username: row.username },
      scopes: parseScopes(row.scopes),
      resource: row.resource,
      grantId: row.grant_id,
    };
  }

  // ---- 撤銷 -----------------------------------------------------------------

  revokeGrant(grantId: string) {
    const now = this.now();
    const revoke = this.db.transaction(() => {
      const changed = this.db
        .prepare(
          "UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        )
        .run(now, grantId).changes;
      this.db
        .prepare("DELETE FROM oauth_tokens WHERE grant_id = ?")
        .run(grantId);
      return changed === 1;
    });
    return revoke();
  }

  /** RFC 7009：以 access 或 refresh token 撤銷它所屬的 grant。只有該用戶端可以撤銷。 */
  revokeByToken(token: string, clientId: string) {
    const row = this.db
      .prepare(
        `SELECT g.id, g.client_id FROM oauth_tokens t
         JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ?`,
      )
      .get(sha256(token)) as { id: string; client_id: string } | undefined;
    if (!row || row.client_id !== clientId) return false;
    return this.revokeGrant(row.id);
  }

  listGrants(userId: string): OAuthGrantInfo[] {
    const rows = this.db
      .prepare(
        `SELECT g.id, g.client_id, c.client_name, g.scopes, g.resource, g.created_at, g.last_used_at
         FROM oauth_grants g JOIN oauth_clients c ON c.client_id = g.client_id
         WHERE g.user_id = ? AND g.revoked_at IS NULL
         ORDER BY g.created_at DESC`,
      )
      .all(userId) as {
      id: string;
      client_id: string;
      client_name: string;
      scopes: string;
      resource: string;
      created_at: number;
      last_used_at: number | null;
    }[];
    return rows.map((row) => ({
      id: row.id,
      clientId: row.client_id,
      clientName: row.client_name,
      scopes: parseScopes(row.scopes),
      resource: row.resource,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
    }));
  }

  /** 撤銷這個使用者全部的 OAuth 授權；回傳撤銷的數量。 */
  revokeAllUserGrants(userId: string) {
    const grants = this.db
      .prepare(
        "SELECT id FROM oauth_grants WHERE user_id = ? AND revoked_at IS NULL",
      )
      .all(userId) as { id: string }[];
    for (const grant of grants) this.revokeGrant(grant.id);
    return grants.length;
  }

  revokeUserGrant(userId: string, grantId: string) {
    const owned = this.db
      .prepare("SELECT 1 FROM oauth_grants WHERE id = ? AND user_id = ?")
      .get(grantId, userId);
    return owned ? this.revokeGrant(grantId) : false;
  }

  /** 清除過期的授權碼與 token，以及 refresh token 也已過期的 grant。 */
  deleteExpired() {
    const now = this.now();
    this.db
      .prepare("DELETE FROM oauth_codes WHERE expires_at <= ?")
      .run(now - 3_600_000);
    this.db.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ?").run(now);
    this.db
      .prepare(
        `UPDATE oauth_grants SET revoked_at = ? WHERE revoked_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = oauth_grants.id)`,
      )
      .run(now);
  }
}

export class OAuthRegistrationLimitError extends Error {
  constructor() {
    super("Too many registered OAuth clients.");
    this.name = "OAuthRegistrationLimitError";
  }
}
