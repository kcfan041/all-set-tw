# syntax=docker/dockerfile:1.7
#
# ALL SET 地端（On-Premises）映像檔。
#
#   docker compose up -d            # 建置並啟動（見 compose.yaml）
#   docker build -t all-set-tw-onprem .
#
# 建置結果與 Cloudflare 無關：不需要 Cloudflare 帳號、API Token 或 wrangler 登入。
# 基底映像檔以 digest 固定；更新版本時請一併更新 digest（見 onprem/docs/DEPLOYMENT.md）。
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

# ---------------------------------------------------------------------------
# build：前端與伺服器 bundle。輸出是與平台無關的 JavaScript，所以固定在建置機
# 的原生架構上執行，跨架構建置（例如在 AMD64 上建 ARM64）不需要模擬這個階段。
# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /src
ENV CI=1 \
    npm_config_audit=false \
    npm_config_fund=false \
    npm_config_update_notifier=false

COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY shared/package.json shared/
RUN --mount=type=cache,target=/root/.npm npm ci

COPY onprem/package.json onprem/package-lock.json onprem/
RUN --mount=type=cache,target=/root/.npm npm ci --prefix onprem --ignore-scripts

COPY . .

ARG ALLSET_BUILD_COMMIT=unknown
ARG ALLSET_BUILD_UPSTREAM_VERSION=unknown
ENV ALLSET_BUILD_COMMIT=${ALLSET_BUILD_COMMIT} \
    ALLSET_BUILD_UPSTREAM_VERSION=${ALLSET_BUILD_UPSTREAM_VERSION}
RUN npm run build -w @taiwan-fin-hub/web \
 && npm run build --prefix onprem

# ---------------------------------------------------------------------------
# proddeps：執行期唯一沒有打包進 bundle 的相依（better-sqlite3 原生模組），
# 在目標架構上安裝對應的預先編譯版本。
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS proddeps
WORKDIR /app
ENV npm_config_audit=false \
    npm_config_fund=false \
    npm_config_update_notifier=false
COPY onprem/package.json onprem/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts

# ---------------------------------------------------------------------------
# runtime
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

# chromium：需要瀏覽器的銀行連接器（取代 Cloudflare Browser Rendering）。
# fonts-noto-cjk：讓銀行頁面的中文正常排版。tini：回收 Chromium 的子程序。
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      chromium \
      fonts-noto-cjk \
      tini \
      tzdata \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    TZ=Asia/Taipei \
    ALLSET_DATA_DIR=/data \
    ALLSET_SECRETS_DIR=/secrets \
    ALLSET_BROWSER_EXECUTABLE=/usr/bin/chromium

WORKDIR /app
COPY --from=proddeps /app/node_modules ./node_modules
COPY --from=build /src/onprem/dist/server.mjs /src/onprem/dist/cli.mjs /src/onprem/dist/build-info.json ./
COPY --from=build /src/onprem/dist/server.mjs.LEGAL.txt ./THIRD_PARTY_LICENSES.txt
COPY --from=build /src/apps/web/dist ./web
COPY --from=build /src/apps/worker/migrations ./migrations
COPY LICENSE ./LICENSE

# 資料與金鑰分屬兩個 volume；以非 root 的 node 使用者（uid 1000）執行。
RUN printf '#!/bin/sh\nexec node /app/cli.mjs "$@"\n' > /usr/local/bin/allset \
 && chmod 0755 /usr/local/bin/allset \
 && mkdir -p /data /secrets \
 && chown node:node /data /secrets \
 && chmod 0700 /data /secrets

USER node
VOLUME ["/data", "/secrets"]
EXPOSE 8787
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=6s --start-period=40s --retries=3 \
  CMD ["node", "/app/cli.mjs", "healthcheck"]

ENTRYPOINT ["tini", "--"]
CMD ["node", "/app/server.mjs"]
