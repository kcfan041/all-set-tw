// 登入雙重驗證：TOTP 與一次性備援碼。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { qrSvg } from "../src/auth/pages-two-factor";
import {
  base32Decode,
  base32Encode,
  createSecretBox,
  currentStep,
  matchTotp,
  otpauthUri,
  totpCode,
} from "../src/auth/two-factor";
import {
  ADMIN,
  setUpAdministrator,
  startTestRuntime,
  TestClient,
} from "./helpers/runtime";

type Started = Awaited<ReturnType<typeof startTestRuntime>>;

describe("TOTP 演算法", () => {
  // RFC 6238 附錄 B 的測試向量（SHA-1，密鑰為 ASCII "12345678901234567890"）；取 8 位數的後 6 位。
  const secret = Buffer.from("12345678901234567890", "ascii");
  const vectors: [number, string][] = [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ];

  it("符合 RFC 6238 的測試向量", () => {
    for (const [seconds, expected] of vectors)
      expect(
        totpCode(secret, currentStep(seconds * 1000)),
        String(seconds),
      ).toBe(expected);
  });

  it("容許前後各一個時間步，其餘拒絕；同一個時間步不接受第二次", () => {
    const now = 1_700_000_000_000;
    const step = currentStep(now);
    expect(matchTotp(secret, totpCode(secret, step), now, null)).toBe(step);
    expect(matchTotp(secret, totpCode(secret, step - 1), now, null)).toBe(
      step - 1,
    );
    expect(matchTotp(secret, totpCode(secret, step + 1), now, null)).toBe(
      step + 1,
    );
    expect(
      matchTotp(secret, totpCode(secret, step - 2), now, null),
    ).toBeUndefined();
    expect(
      matchTotp(secret, totpCode(secret, step + 2), now, null),
    ).toBeUndefined();
    // 防重放。
    expect(
      matchTotp(secret, totpCode(secret, step), now, step),
    ).toBeUndefined();
    expect(
      matchTotp(secret, totpCode(secret, step - 1), now, step),
    ).toBeUndefined();
    for (const bad of ["", "12345", "1234567", "abcdef", "12 345"])
      expect(matchTotp(secret, bad, now, null), bad).toBeUndefined();
  });

  it("base32 編解碼可來回轉換（RFC 4648 測試向量）", () => {
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Encode(Buffer.from("foob"))).toBe("MZXW6YQ");
    expect(base32Decode("MZXW6YTBOI").toString()).toBe("foobar");
    expect(base32Decode("mzxw 6ytb oi").toString()).toBe("foobar");
    const random = Buffer.from(
      Array.from({ length: 20 }, (_, index) => (index * 37 + 11) % 256),
    );
    expect(base32Decode(base32Encode(random)).equals(random)).toBe(true);
    expect(() => base32Decode("not-base32!")).toThrow();
  });

  it("otpauth URI 與 QR code 可供驗證器 App 使用", () => {
    const uri = otpauthUri({
      secret: "JBSWY3DPEHPK3PXP",
      account: "admin",
      issuer: "ALL SET",
    });
    expect(uri).toBe(
      "otpauth://totp/ALL%20SET:admin?secret=JBSWY3DPEHPK3PXP&issuer=ALL+SET&algorithm=SHA1&digits=6&period=30",
    );
    const svg = qrSvg(uri);
    expect(svg).toMatch(/^<svg [^>]*viewBox="0 0 \d+ \d+"/);
    expect(svg).not.toContain("<script");
    // 內嵌圖形，不引用任何外部資源。
    expect(svg).not.toMatch(/href=|src=|url\(/);
  });

  it("密鑰以衍生金鑰加密；金鑰不同或密文被改過都無法解開", () => {
    const box = createSecretBox("k".repeat(64));
    const sealed = box.seal(secret);
    expect(sealed).not.toContain(base32Encode(secret));
    expect(box.open(sealed).equals(secret)).toBe(true);
    expect(box.seal(secret)).not.toBe(sealed); // 每次加密使用不同的 IV
    expect(() => createSecretBox("x".repeat(64)).open(sealed)).toThrow();
    const parts = sealed.split(".");
    parts[3] = `${parts[3]!.startsWith("A") ? "B" : "A"}${parts[3]!.slice(1)}`;
    expect(() => box.open(parts.join("."))).toThrow();
  });
});

describe("雙重驗證流程", () => {
  let started: Started;
  let browser: TestClient;

  beforeEach(async () => {
    started = await startTestRuntime();
    browser = await setUpAdministrator(started.runtime);
  });
  afterEach(() => started.dispose());

  const codeFor = (secret: string, offset = 0) =>
    totpCode(base32Decode(secret), currentStep(Date.now()) + offset);

  /** 走完設定流程，回傳密鑰與備援碼。 */
  const enable = async () => {
    const begun = await browser.form("/onprem/account/2fa/begin", {
      password: ADMIN.password,
    });
    expect(begun.status).toBe(200);
    const page = await begun.text();
    expect(page).toContain("<svg");
    const secret = /<code class="token">([A-Z2-7 ]+)<\/code>/
      .exec(page)![1]!
      .replace(/ /g, "");
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const confirmed = await browser.form("/onprem/account/2fa/confirm", {
      code: codeFor(secret),
    });
    expect(confirmed.status).toBe(200);
    const backupCodes = [
      ...(await confirmed.text()).matchAll(/([A-Z2-7]{5}-[A-Z2-7]{5})/g),
    ].map((match) => match[1]!);
    return { secret, backupCodes };
  };

  const loginWithPassword = async () => {
    const client = new TestClient(started.runtime.handler);
    const response = await client.form("/onprem/login", {
      ...ADMIN,
      next: "/#/assets",
    });
    return { client, response };
  };

  it("預設未啟用；使用者可以自行啟用，並取得 10 組備援碼", async () => {
    expect(await (await browser.request("/onprem/account")).text()).toContain(
      "設定雙重驗證",
    );
    const settings = await (
      await browser.request("/onprem/account/2fa")
    ).text();
    expect(settings).toContain("尚未啟用");

    // 開始設定需要密碼；確認需要正確的驗證碼。
    expect(
      (
        await browser.form("/onprem/account/2fa/begin", {
          password: "wrong-password!",
        })
      ).status,
    ).toBe(403);
    const { secret, backupCodes } = await enable();
    expect(new Set(backupCodes).size).toBe(10);
    expect(
      started.runtime.twoFactor.isEnabled(
        started.runtime.auth.listUsers()[0]!.id,
      ),
    ).toBe(true);
    expect(await (await browser.request("/onprem/account")).text()).toContain(
      "管理雙重驗證",
    );

    // 資料庫內沒有明文的密鑰與備援碼。
    const dump = JSON.stringify([
      started.runtime.platformSqlite.prepare("SELECT * FROM auth_totp").all(),
      started.runtime.platformSqlite
        .prepare("SELECT * FROM auth_backup_codes")
        .all(),
    ]);
    expect(dump).not.toContain(secret);
    for (const code of backupCodes) {
      expect(dump).not.toContain(code);
      expect(dump).not.toContain(code.replace("-", ""));
    }
  });

  it("確認時驗證碼錯誤就不會啟用", async () => {
    await browser.form("/onprem/account/2fa/begin", {
      password: ADMIN.password,
    });
    const wrong = await browser.form("/onprem/account/2fa/confirm", {
      code: "000000",
    });
    expect(wrong.status).toBe(400);
    const user = started.runtime.auth.listUsers()[0]!;
    expect(started.runtime.twoFactor.isEnabled(user.id)).toBe(false);
    // 未啟用時，登入只需要密碼。
    const { client, response } = await loginWithPassword();
    expect(response.headers.get("Location")).toBe("/#/assets");
    expect((await client.request("/api/summary")).status).toBe(200);
    // 可以取消尚未完成的設定。
    await browser.form("/onprem/account/2fa/cancel", {});
    expect(started.runtime.twoFactor.pendingSecret(user.id)).toBeUndefined();
  });

  it("啟用後：只有密碼無法登入，必須再通過驗證碼", async () => {
    const { secret } = await enable();
    const { client, response } = await loginWithPassword();
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/onprem/login/2fa");
    // 還沒有 session：API 與 MCP 的授權頁都進不去。
    expect(
      response.headers
        .getSetCookie()
        .some((cookie) => cookie.startsWith("allset_session=")),
    ).toBe(false);
    expect((await client.request("/api/summary")).status).toBe(401);
    expect((await client.request("/onprem/account")).status).toBe(303);
    expect((await client.request("/onprem/login/2fa")).status).toBe(200);

    expect(
      (await client.form("/onprem/login/2fa", { code: "000000" })).status,
    ).toBe(401);
    expect((await client.request("/api/summary")).status).toBe(401);

    const verified = await client.form("/onprem/login/2fa", {
      code: codeFor(secret, 1),
    });
    expect(verified.status).toBe(303);
    // 回到登入前要去的頁面。
    expect(verified.headers.get("Location")).toBe("/#/assets");
    expect((await client.request("/api/summary")).status).toBe(200);
  });

  it("同一組驗證碼不能重複使用（防重放）", async () => {
    const { secret } = await enable();
    const code = codeFor(secret, 1);
    const first = await loginWithPassword();
    expect(
      (await first.client.form("/onprem/login/2fa", { code })).status,
    ).toBe(303);
    const second = await loginWithPassword();
    expect(
      (await second.client.form("/onprem/login/2fa", { code })).status,
    ).toBe(401);
  });

  it("沒有先通過密碼就不能進入第二步驟；偽造的狀態 Cookie 無效", async () => {
    const { secret } = await enable();
    const stranger = new TestClient(started.runtime.handler);
    const page = await stranger.request("/onprem/login/2fa");
    expect(page.status).toBe(303);
    expect(page.headers.get("Location")).toBe("/onprem/login");
    const forged = await stranger.request("/onprem/login/2fa", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie:
          "allset_2fa=eyJ1c2VySWQiOiJ4IiwibmV4dCI6Ii8iLCJleHAiOjk5OTk5OTk5OTk5OTl9.AAAA",
      },
      body: new URLSearchParams({ code: codeFor(secret) }).toString(),
    });
    expect(forged.status).toBe(303);
    expect(forged.headers.get("Location")).toBe("/onprem/login");
    expect(forged.headers.getSetCookie()).toEqual([]);
  });

  it("備援碼可以代替驗證碼登入，每組只能用一次", async () => {
    const { backupCodes } = await enable();
    const [code] = backupCodes;
    const first = await loginWithPassword();
    // 大小寫與分隔符號不影響。
    const used = await first.client.form("/onprem/login/2fa", {
      code: code!.toLowerCase().replace("-", " "),
    });
    expect(used.status).toBe(303);
    expect((await first.client.request("/api/summary")).status).toBe(200);

    const second = await loginWithPassword();
    expect(
      (await second.client.form("/onprem/login/2fa", { code: code! })).status,
    ).toBe(401);
    expect(
      (await second.client.form("/onprem/login/2fa", { code: backupCodes[1]! }))
        .status,
    ).toBe(303);
    const user = started.runtime.auth.listUsers()[0]!;
    expect(started.runtime.twoFactor.remainingBackupCodes(user.id)).toBe(8);
  });

  it("第二步驟連續失敗會鎖定，鎖定期間正確的驗證碼也被拒絕", async () => {
    const { secret } = await enable();
    const { client } = await loginWithPassword();
    for (let attempt = 0; attempt < 5; attempt += 1)
      expect(
        (await client.form("/onprem/login/2fa", { code: "000000" })).status,
      ).toBe(401);
    expect(
      (await client.form("/onprem/login/2fa", { code: codeFor(secret, 1) }))
        .status,
    ).toBe(429);
    // 從密碼步驟重新開始也一樣被鎖定。
    expect((await loginWithPassword()).response.status).toBe(429);
  });

  it("重新產生備援碼與停用都需要密碼加驗證碼", async () => {
    const { secret, backupCodes } = await enable();
    const user = started.runtime.auth.listUsers()[0]!;

    expect(
      (
        await browser.form("/onprem/account/2fa/backup-codes", {
          password: "wrong-password!",
          code: codeFor(secret, 1),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await browser.form("/onprem/account/2fa/backup-codes", {
          password: ADMIN.password,
          code: "000000",
        })
      ).status,
    ).toBe(403);
    const regenerated = await browser.form("/onprem/account/2fa/backup-codes", {
      password: ADMIN.password,
      code: codeFor(secret, 1),
    });
    expect(regenerated.status).toBe(200);
    const fresh = [
      ...(await regenerated.text()).matchAll(/([A-Z2-7]{5}-[A-Z2-7]{5})/g),
    ].map((match) => match[1]!);
    expect(fresh).toHaveLength(10);
    // 舊的備援碼全部失效。
    expect(
      started.runtime.twoFactor.verify(user.id, backupCodes[0]!),
    ).toBeUndefined();

    expect(
      (
        await browser.form("/onprem/account/2fa/disable", {
          password: ADMIN.password,
          code: "000000",
        })
      ).status,
    ).toBe(403);
    expect(started.runtime.twoFactor.isEnabled(user.id)).toBe(true);
    // 以備援碼也可以停用（驗證器遺失時）。
    const disabled = await browser.form("/onprem/account/2fa/disable", {
      password: ADMIN.password,
      code: fresh[0]!,
    });
    expect(disabled.status).toBe(200);
    expect(started.runtime.twoFactor.isEnabled(user.id)).toBe(false);
    expect(started.runtime.twoFactor.remainingBackupCodes(user.id)).toBe(0);
    // 停用後只需要密碼。
    expect((await loginWithPassword()).response.headers.get("Location")).toBe(
      "/#/assets",
    );
    // 可以重新啟用，而且是新的密鑰。
    const again = await enable();
    expect(again.secret).not.toBe(secret);
  });

  it("設定頁的操作必須同源且已登入", async () => {
    const anonymous = new TestClient(started.runtime.handler);
    expect((await anonymous.request("/onprem/account/2fa")).status).toBe(303);
    expect(
      (
        await anonymous.form("/onprem/account/2fa/begin", {
          password: ADMIN.password,
        })
      ).status,
    ).toBe(303);
    const crossSite = await browser.request("/onprem/account/2fa/begin", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://evil.example",
      },
      body: new URLSearchParams({ password: ADMIN.password }).toString(),
    });
    expect(crossSite.status).toBe(403);
    const user = started.runtime.auth.listUsers()[0]!;
    expect(started.runtime.twoFactor.pendingSecret(user.id)).toBeUndefined();
  });

  it("啟用雙重驗證後，MCP 的 OAuth 授權也必須先通過第二步驟", async () => {
    const { secret } = await enable();
    const registered = (await (
      await started.runtime.handler(
        new Request("http://localhost:8787/onprem/oauth/register", {
          method: "POST",
          headers: {
            Host: "localhost:8787",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:9999/cb"] }),
        }),
      )
    ).json()) as { client_id: string };
    const fields = {
      response_type: "code",
      client_id: registered.client_id,
      redirect_uri: "http://127.0.0.1:9999/cb",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      decision: "approve",
    };
    const { client } = await loginWithPassword();
    // 只通過密碼：授權請求被導回登入，同意表單被拒絕。
    const early = await client.request(
      `/onprem/oauth/authorize?${new URLSearchParams(fields)}`,
    );
    expect(early.headers.get("Location")).toMatch(/^\/onprem\/login\?next=/);
    expect((await client.form("/onprem/oauth/authorize", fields)).status).toBe(
      403,
    );
    await client.form("/onprem/login/2fa", { code: codeFor(secret, 1) });
    const approved = await client.form("/onprem/oauth/authorize", fields);
    expect(
      new URL(approved.headers.get("Location")!).searchParams.get("code"),
    ).toBeTruthy();
  });

  it("加密金鑰換過後密鑰無法解開：登入被拒，但不會當機，可由 CLI 救援", async () => {
    await enable();
    const user = started.runtime.auth.listUsers()[0]!;
    // 模擬以另一把金鑰加密的資料列。
    started.runtime.platformSqlite
      .prepare("UPDATE auth_totp SET secret_encrypted = ?")
      .run(
        createSecretBox("z".repeat(64)).seal(
          Buffer.from("12345678901234567890"),
        ),
      );
    const { client } = await loginWithPassword();
    expect(
      (await client.form("/onprem/login/2fa", { code: "123456" })).status,
    ).toBe(401);
    // CLI 的 disable-2fa 做的事：刪除資料列。
    started.runtime.platformSqlite
      .prepare("DELETE FROM auth_backup_codes WHERE user_id = ?")
      .run(user.id);
    started.runtime.platformSqlite
      .prepare("DELETE FROM auth_totp WHERE user_id = ?")
      .run(user.id);
    started.runtime.auth.clearLoginFailures(`user:${ADMIN.username}`);
    started.runtime.auth.clearLoginFailures("addr:unknown");
    expect((await loginWithPassword()).response.headers.get("Location")).toBe(
      "/#/assets",
    );
  });
});
