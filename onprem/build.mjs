// 將上游 Worker（apps/worker）與地端主機程式打包成單一 Node.js ESM bundle。
// 上游原始碼不需修改 import：Cloudflare 專屬模組在這裡以 alias 換成本機 shim。
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const outdir = path.join(here, "dist");

function git(...args) {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

const buildInfo = {
  commit: process.env.ALLSET_BUILD_COMMIT || git("rev-parse", "HEAD"),
  upstreamVersion:
    process.env.ALLSET_BUILD_UPSTREAM_VERSION ||
    git("describe", "--tags", "--abbrev=0"),
  builtAt: new Date().toISOString(),
};

await build({
  absWorkingDir: here,
  entryPoints: {
    server: "src/main.ts",
    cli: "src/cli.ts",
  },
  outdir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: "linked",
  legalComments: "external",
  logLevel: "info",
  // 原生模組不打包，由 onprem/node_modules 提供。
  external: ["better-sqlite3"],
  alias: {
    "cloudflare:workers": path.join(here, "src/shims/cloudflare-workers.ts"),
  },
  define: {
    __ONPREM_BUILD_INFO__: JSON.stringify(buildInfo),
  },
  banner: {
    // 打包進來的 CommonJS 相依（web-push、node-forge 等）需要 require。
    js: [
      'import { createRequire as __allsetCreateRequire } from "node:module";',
      "const require = __allsetCreateRequire(import.meta.url);",
    ].join("\n"),
  },
});

mkdirSync(outdir, { recursive: true });
writeFileSync(
  path.join(outdir, "build-info.json"),
  `${JSON.stringify(buildInfo, null, 2)}\n`,
);
