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
# rootfs：組出執行期的檔案系統。最後一個階段會把它壓成單一層，
# 所以這裡刪掉的東西（npm、yarn、文件）才真的不會出現在映像檔裡。
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS rootfs

# 中文字型。預設用文泉驛微米黑（約 5 MB，涵蓋繁體與簡體）讓銀行頁面正常排版；
# 需要 Noto 的字形時以 --build-arg CJK_FONT_PACKAGE=fonts-noto-cjk 建置（多約 85 MB）。
ARG CJK_FONT_PACKAGE=fonts-wqy-microhei

# 可重現的建置（選用）：指定 snapshot.debian.org 的時間戳（例如 20261201T000000Z）時，
# 系統套件固定在那個時間點的版本，同一個 commit 重新建置會得到相同的 Chromium。
# 預設不指定：每次建置取得當下最新的安全更新。映像檔內的 /usr/share/allset-packages.txt
# 記錄實際安裝的版本。
ARG DEBIAN_SNAPSHOT=
RUN if [ -n "${DEBIAN_SNAPSHOT}" ]; then \
      printf '%s\n' \
        "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} bookworm main" \
        "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} bookworm-updates main" \
        "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT} bookworm-security main" \
        > /etc/apt/sources.list \
   && rm -f /etc/apt/sources.list.d/debian.sources; \
    fi

# chromium：需要瀏覽器的銀行連接器（取代 Cloudflare Browser Rendering）。
# tini：回收 Chromium 的子程序。
# 安裝後移除用不到的檔案（這個階段最後會被壓成單一層，所以刪除是有效的）：
#   - Chromium 以 headless 模式執行、繪圖走它內建的 SwiftShader，用不到 Mesa 的 DRI 驅動
#     （以及只有它需要的 LLVM、Z3）、圖示佈景與 Vulkan 驗證層。
#   - 執行期不需要套件管理工具：npm、corepack、yarn 與 Node.js 的標頭檔。
#   - 文件與 man page；各套件的 copyright 檔保留。
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      chromium \
      "${CJK_FONT_PACKAGE}" \
      tini \
      tzdata \
 && dpkg-query -W -f='${Package} ${Version}\n' > /usr/share/allset-packages.txt \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /var/log/apt /var/log/dpkg.log \
 && find /usr/share/doc -type f ! -name copyright -delete \
 && find /usr/share/doc -type d -empty -delete \
 && rm -rf /usr/share/man/* /usr/share/icons/* \
      /usr/lib/*-linux-gnu/dri /usr/lib/*-linux-gnu/libLLVM* /usr/lib/*-linux-gnu/libz3* \
      /usr/lib/chromium/libVkLayer_khronos_validation.so \
      /usr/local/lib/node_modules /usr/local/include /usr/local/share/doc /usr/local/share/man \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
      /usr/local/CHANGELOG.md /usr/local/README.md /root/.npm /tmp/*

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

# ---------------------------------------------------------------------------
# runtime：把上面的檔案系統壓成單一層。
# ---------------------------------------------------------------------------
FROM scratch AS runtime
COPY --from=rootfs / /

ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    TZ=UTC \
    ALLSET_DATA_DIR=/data \
    ALLSET_SECRETS_DIR=/secrets \
    ALLSET_BROWSER_EXECUTABLE=/usr/bin/chromium

WORKDIR /app
USER node
VOLUME ["/data", "/secrets"]
EXPOSE 8787
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=6s --start-period=40s --retries=3 \
  CMD ["node", "/app/cli.mjs", "healthcheck"]

ENTRYPOINT ["tini", "--"]
CMD ["node", "/app/server.mjs"]
