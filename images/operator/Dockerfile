# formica の operator のイメージ。静的な Go の binary を distroless の nonroot で動かす。
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS build
WORKDIR /src
ENV GOPROXY=direct CGO_ENABLED=0
COPY operator/go.mod operator/go.sum ./
RUN go mod download
COPY operator ./
RUN go build -trimpath -ldflags="-s -w" -o /out/operator ./cmd

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /out/operator /operator
USER 65532:65532
ENTRYPOINT ["/operator"]
