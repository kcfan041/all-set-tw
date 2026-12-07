// Workers Static Assets（ASSETS binding）的本機實作：提供 apps/web/dist 的靜態檔。
// 行為比照 wrangler.app.toml 的預設值：找不到檔案回 404（前端使用 hash 路由，不需要 SPA fallback）。
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

async function fileInfo(file: string) {
  try {
    const info = await stat(file);
    return info.isFile() ? info : undefined;
  } catch {
    return undefined;
  }
}

export function createAssetsBinding(directory: string): Fetcher {
  const root = path.resolve(directory);

  async function resolveFile(pathname: string) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return undefined;
    }
    if (decoded.includes("\0")) return undefined;
    const relative = path.normalize(decoded).replace(/^[/\\]+/, "");
    const candidates = decoded.endsWith("/")
      ? [path.join(relative, "index.html")]
      : [relative, `${relative}.html`, path.join(relative, "index.html")];
    for (const candidate of candidates) {
      const file = path.resolve(root, candidate);
      // 不允許離開靜態檔目錄。
      if (file !== root && !file.startsWith(`${root}${path.sep}`)) continue;
      const info = await fileInfo(file);
      if (info) return { file, info };
    }
    return undefined;
  }

  async function fetchAsset(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const request = new Request(input as Request, init);
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });

    const { pathname } = new URL(request.url);
    const resolved = await resolveFile(pathname);
    if (!resolved) return new Response("Not Found", { status: 404 });

    const { file, info } = resolved;
    const etag = `"${createHash("sha1")
      .update(`${info.size}:${info.mtimeMs}`)
      .digest("base64url")}"`;
    const headers = new Headers({
      "Content-Type":
        CONTENT_TYPES[path.extname(file).toLowerCase()] ??
        "application/octet-stream",
      ETag: etag,
      // Vite 輸出的 /assets/* 檔名含內容雜湊，可以長期快取；其餘每次重新驗證。
      "Cache-Control": pathname.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    });
    if (request.headers.get("If-None-Match") === etag)
      return new Response(null, { status: 304, headers });
    if (request.method === "HEAD") {
      headers.set("Content-Length", String(info.size));
      return new Response(null, { status: 200, headers });
    }
    return new Response(await readFile(file), { status: 200, headers });
  }

  return { fetch: fetchAsset } as unknown as Fetcher;
}
