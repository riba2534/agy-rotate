# 构建：make image（等价于 docker build -t agy-rotate:local .）
FROM golang:1.27-alpine AS build
WORKDIR /src
ENV CGO_ENABLED=0 GOPROXY=https://goproxy.cn,direct
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG VERSION=dev
LABEL org.opencontainers.image.title="agy-rotate" \
      org.opencontainers.image.description="Self-hosted account rotation gateway for agy" \
      org.opencontainers.image.source="https://github.com/riba2534/agy-rotate"
RUN go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/agy-rotate ./cmd/agy-rotate

FROM alpine:3
RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -S agy \
    && adduser -S -G agy agy
COPY --from=build /out/agy-rotate /usr/local/bin/agy-rotate
ENV AGY_ROTATE_DATA=/data \
    AGY_ROTATE_WEB_LISTEN=0.0.0.0:18120 \
    AGY_ROTATE_PROXY_LISTEN=0.0.0.0:18121
EXPOSE 18120 18121
VOLUME ["/data"]
USER agy:agy
ENTRYPOINT ["agy-rotate"]
CMD ["serve"]
