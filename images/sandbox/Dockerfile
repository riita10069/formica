# 重い sandbox のイメージ。本物の toolchain と、harness が exec でつなぐ sandboxd (pi-env の daemon) を持つ。
# 認証情報は何も入れない。package registry には proxy を通してだけ出る。
FROM node:24-bookworm-slim AS daemon
WORKDIR /pkg
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/sandbox/package.json ./packages/sandbox/package.json
COPY packages/core/package.json ./packages/core/package.json
RUN pnpm install --frozen-lockfile --prod --filter @formica/sandbox...

FROM node:24-bookworm
ARG TARGETARCH
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl python3 build-essential \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable
COPY --from=daemon /pkg/packages/sandbox/node_modules/@earendil-works/pi-env/bin /tmp/pi-env-bin
RUN if [ "${TARGETARCH}" = "arm64" ]; then arch=arm64; else arch=x64; fi \
  && install -m 0755 "/tmp/pi-env-bin/pi-env-linux-${arch}/pi-env" /usr/local/bin/sandboxd \
  && rm -rf /tmp/pi-env-bin \
  && useradd --uid 10001 --create-home --home-dir /home/sandbox sandbox \
  # 作業領域の EBS は root の持ち物で、fsGroup で書ける。git はほかの人の持ち物のリポジトリを断るので、この sandbox の中では許す。
  # sandbox は一つの利用者だけが使い、ほかの人のリポジトリは置かない。
  && git config --system --add safe.directory '*' \
  && mkdir -p /workspace && chown 10001:10001 /workspace
# builder の lsp の extension が openProcess で動かす言語サーバー。Agent の YAML の lsp の command と同じものを、版を固定して入れる。
RUN npm install --global --no-fund --no-audit typescript-language-server@6.1.0 typescript@6.0.3 \
  && npm cache clean --force
USER 10001:10001
WORKDIR /workspace
ENV HOME=/home/sandbox
CMD ["sleep", "infinity"]
