# formica の Temporal の server のイメージ。公式のイメージの起動の手順と設定の雛形をそのまま使い、server の実行ファイルだけを、
# Pod の ServiceAccount の token を TokenReview で確かめる ClaimMapper を足したものに替える。
FROM golang:1.26-bookworm AS build
WORKDIR /src
# module の取り方。proxy.golang.org に届かない network では direct を渡す。
ARG GOPROXY=https://proxy.golang.org,direct
ENV GOPROXY=${GOPROXY}
COPY temporal-server/go.mod temporal-server/go.sum ./
RUN go mod download
COPY temporal-server/*.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/temporal-server .

FROM temporalio/server:1.32.2
COPY --from=build /out/temporal-server /usr/local/bin/temporal-server
