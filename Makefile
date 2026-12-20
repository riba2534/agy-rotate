VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
DEPLOY_DIR ?= $(HOME)/.config/agy-rotate-docker

.PHONY: build test test-race vet fmt fmt-check check install image deploy

build:
	CGO_ENABLED=0 go build -trimpath -ldflags "-X main.version=$(VERSION)" -o bin/agy-rotate ./cmd/agy-rotate

test: test-race

test-race:
	go test -race ./...

fmt:
	gofmt -w $$(find . -name '*.go' -not -path './.git/*')

fmt-check:
	test -z "$$(gofmt -l $$(find . -name '*.go' -not -path './.git/*'))"

vet:
	go vet ./...

check: fmt-check vet test-race

# 安装宿主机 CLI 到 $(go env GOPATH)/bin
install:
	CGO_ENABLED=0 go install -trimpath -ldflags "-X main.version=$(VERSION)" ./cmd/agy-rotate

image:
	docker build --build-arg VERSION=$(VERSION) -t agy-rotate:local .

# 重建镜像并重启本机服务（先运行过 agy-rotate setup）
deploy: image
	docker compose -f $(DEPLOY_DIR)/compose.yaml up -d
