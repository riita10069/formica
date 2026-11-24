# formica の operator のイメージ。静的な Go の binary を distroless の nonroot で動かす。
FROM golang:1.27-bookworm AS build
WORKDIR /src
ENV GOPROXY=direct CGO_ENABLED=0
COPY operator/go.mod operator/go.sum ./
RUN go mod download
COPY operator ./
RUN go build -trimpath -ldflags="-s -w" -o /out/operator ./cmd

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/operator /operator
USER 65532:65532
ENTRYPOINT ["/operator"]
