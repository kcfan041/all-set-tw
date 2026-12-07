// 主機層驗證完成後，以短效的內部憑證把身分交給上游 Worker 的 accessMiddleware。
//
// 憑證放在 Cf-Access-Jwt-Assertion 標頭：上游 MCP 在 Worker 內部呼叫 /api 時只轉送
// 這個標頭與 Cookie，因此不需要修改 MCP 就能讓內部呼叫帶著同一個身分與權限。
// 用戶端送來的同名標頭一律在主機層移除，無法偽造。
//
// 金鑰每次啟動隨機產生、只存在記憶體中；憑證以 HMAC-SHA256 簽章，有效 10 分鐘。
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { TokenScope } from "./store";

export const ASSERTION_HEADER = "Cf-Access-Jwt-Assertion";
const ASSERTION_PREFIX = "onprem.v1";
const ASSERTION_TTL_MS = 10 * 60 * 1000;

export type Identity = {
  username: string;
  /** session：瀏覽器登入，擁有全部權限。token：API token，依 scopes 限制。 */
  kind: "session" | "token";
  scopes: TokenScope[];
  /**
   * 只用於 OAuth 的 MCP 請求：主機層為這一次請求產生的識別碼。
   * 內部 /api 呼叫因為缺少 scope 被拒絕時，以它回報給主機層（見 takeDenial）。
   */
  stepUp?: string;
};

type AssertionPayload = Identity & { exp: number };

export type VerifyResult =
  { ok: true; email?: string } | { ok: false; message: string };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
// 外部請求的路徑含 /api 前綴；MCP 在 Worker 內部呼叫 /api 子應用時不含。
const SYNC_PATH = /^(?:\/api)?\/connectors\/[^/]+\/(?:sync|captcha)(?:\/|$)/;

/** token 的 scope 是否允許這個請求。瀏覽器 session 不受限。 */
export function isRequestAllowed(
  identity: Identity,
  method: string,
  pathname: string,
): boolean {
  if (identity.kind === "session") return true;
  // MCP 的 JSON-RPC 一律是 POST；工具實際的讀寫由它內部呼叫的 /api 請求判斷。
  if (pathname === "/mcp" || pathname === "/mcp/") return true;
  if (SAFE_METHODS.has(method.toUpperCase())) return true;
  if (identity.scopes.includes("write")) return true;
  return identity.scopes.includes("sync") && SYNC_PATH.test(pathname);
}

/** 這個請求最少需要哪一個 scope（read 以外）。 */
export function requiredScope(method: string, pathname: string): TokenScope {
  if (SAFE_METHODS.has(method.toUpperCase())) return "read";
  return SYNC_PATH.test(pathname) ? "sync" : "write";
}

export class AssertionAuthority {
  private readonly key = randomBytes(32);
  private readonly denials = new Map<string, Set<TokenScope>>();

  /** 取出（並清除）某次請求在 Worker 內部因缺少 scope 被拒絕的紀錄。 */
  takeDenial(stepUp: string): TokenScope[] | undefined {
    const denied = this.denials.get(stepUp);
    this.denials.delete(stepUp);
    return denied ? [...denied] : undefined;
  }

  constructor(private readonly now: () => number = Date.now) {}

  private sign(payload: string) {
    return createHmac("sha256", this.key).update(payload).digest("base64url");
  }

  issue(identity: Identity) {
    const payload = Buffer.from(
      JSON.stringify({
        ...identity,
        exp: this.now() + ASSERTION_TTL_MS,
      } satisfies AssertionPayload),
    ).toString("base64url");
    return `${ASSERTION_PREFIX}.${payload}.${this.sign(payload)}`;
  }

  read(assertion: string | null): Identity | undefined {
    if (!assertion?.startsWith(`${ASSERTION_PREFIX}.`)) return undefined;
    const [payload, signature, ...rest] = assertion
      .slice(ASSERTION_PREFIX.length + 1)
      .split(".");
    if (!payload || !signature || rest.length > 0) return undefined;
    const expected = Buffer.from(this.sign(payload));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
      return undefined;
    try {
      const parsed = JSON.parse(
        Buffer.from(payload, "base64url").toString("utf8"),
      ) as AssertionPayload;
      if (typeof parsed.exp !== "number" || parsed.exp <= this.now())
        return undefined;
      return {
        username: parsed.username,
        kind: parsed.kind,
        scopes: parsed.scopes,
        ...(typeof parsed.stepUp === "string" ? { stepUp: parsed.stepUp } : {}),
      };
    } catch {
      return undefined;
    }
  }

  /** 交給上游 Env.ONPREM_AUTH 的驗證器；上游每個 /api 與 /mcp 請求都會呼叫。 */
  verifier() {
    return {
      verify: async (request: Request): Promise<VerifyResult> => {
        const identity = this.read(request.headers.get(ASSERTION_HEADER));
        if (!identity)
          return { ok: false, message: "Authentication is required." };
        const { pathname } = new URL(request.url);
        if (!isRequestAllowed(identity, request.method, pathname)) {
          if (identity.stepUp) {
            const denied =
              this.denials.get(identity.stepUp) ?? new Set<TokenScope>();
            denied.add(requiredScope(request.method, pathname));
            this.denials.set(identity.stepUp, denied);
          }
          return {
            ok: false,
            message:
              "This API token is not allowed to perform this operation (missing scope).",
          };
        }
        return { ok: true, email: identity.username };
      },
    };
  }
}
