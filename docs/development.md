# 开发指南

## 环境

- Go 1.27+
- Docker 可选，用于镜像和 Compose 验证
- 不需要 CGO

## 常用命令

```bash
make test
make vet
make build
make image
```

提交前应运行 `go test ./...`、`go vet ./...` 和 `git diff --check`。

## 代码结构

| 目录 | 作用 |
|---|---|
| `cmd/agy-rotate` | CLI 和服务启动接线 |
| `internal/model` | 共享类型和错误 |
| `internal/googleapi` | OAuth、Cloud Code、额度请求 |
| `internal/oauthprofile` | agy OAuth profile 发现和验证 |
| `internal/pool` | 账号状态、额度、轮换 |
| `internal/lease` | 远程会话租约 |
| `internal/proxy` | 本地 Cloud Code 代理 |
| `internal/gateway` | 远程网关和机器管理 API |
| `internal/client` | 远程机器 agent 和客户端配置 |
| `internal/store` | SQLite 持久化 |
| `internal/web` | Web 页面和管理 API |
| `deploy` | Compose 和 shim 模板 |

## 测试原则

- 代理测试使用 httptest，不访问真实 Google
- OAuth 测试使用假的 token endpoint
- 网关测试验证 token、目标白名单、流式响应和注册流程
- 不在测试文件中写入真实账号、token、域名或凭据

## 文档和图

Mermaid 源文件在 `docs/diagrams/*.mmd`。已有 SVG 可直接查看。修改图后可使用仓库中的 `docs/diagrams/build.py` 重新生成 SVG，生成脚本只使用 Python 标准库。
