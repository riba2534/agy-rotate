VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
DEPLOY_DIR ?= $(HOME)/.config/agy-rotate-docker

.PHONY: build test vet install image deploy

build:
	CGO_ENABLED=0 go build -trimpath -ldflags "-X main.version=$(VERSION)" -o bin/agy-rotate ./cmd/agy-rotate

test:
	go test -race ./...

vet:
	gofmt -l . | (! grep .)
	go vet ./...

# 安装宿主机 CLI 到 $(go env GOPATH)/bin
install:
	CGO_ENABLED=0 go install -trimpath -ldflags "-X main.version=$(VERSION)" ./cmd/agy-rotate

image:
	docker build --build-arg VERSION=$(VERSION) -t agy-rotate:local .

# 重建镜像并重启本机服务（先运行过 agy-rotate setup）
deploy: image
	docker compose -f $(DEPLOY_DIR)/compose.yaml up -d
