<p align="center">
  <img src="docs/images/logo.svg" alt="agy-rotate Logo" width="112" />
</p>

<h1 align="center">agy-rotate</h1>

<p align="center">
  <strong>面向 Google Antigravity CLI 的自托管多账号代理与中心网关</strong>
  <br />
  让本机和远程机器都可以用同一个账号池，自动处理额度、换号和流式转发。
</p>

<p align="center">
  <a href="https://github.com/riba2534/agy-rotate/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/riba2534/agy-rotate/ci.yml?branch=main&style=for-the-badge&label=CI" alt="CI" /></a>
  <a href="https://go.dev/"><img src="https://img.shields.io/badge/Go-1.27%2B-00ADD8?style=for-the-badge&logo=go&logoColor=white" alt="Go 1.27+" /></a>
  <a href="https://docs.docker.com/compose/"><img src="https://img.shields.io/badge/Docker-Compose-2496ED?style=for-the-badge&logo=docker&logoColor=white" alt="Docker Compose" /></a>
  <a href="https://github.com/riba2534/agy-rotate/stargazers"><img src="https://img.shields.io/github/stars/riba2534/agy-rotate?style=for-the-badge&color=f5a623" alt="GitHub Stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0F766E?style=for-the-badge" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="#agy-rotate-是什么">介绍</a> ·
  <a href="#功能">功能</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#中心网关">中心网关</a> ·
  <a href="#工作原理">原理</a> ·
  <a href="#日常运维">运维</a> ·
  <a href="#开发">开发</a> ·
  <a href="docs/troubleshooting.md">排障</a>
</p>

<p align="center">
  <img src="docs/images/dashboard-dark.png" alt="agy-rotate 网关控制台" width="900" />
</p>

---

## agy-rotate 是什么

`agy-rotate` 是 Google Antigravity CLI（`agy`）的多账号代理和中心网关。它把多个已授权账号放进账号池，根据模型分组、额度和上游错误选择账号，并把请求流式转发给 Cloud Code。

项目支持两种运行方式：

- **本机模式**。Docker Compose 在当前机器运行账号池、代理和 Web 看板。
- **中心网关模式**。一台中心机器保存账号池，其他机器安装本地 agent 和 `agy` shim，通过 HTTPS 使用中心账号池。

当前项目只支持合法、合规的 Google 账号和服务使用。请先确认你遵守 Google、Antigravity 和所在组织的条款。

![agy-rotate dashboard](docs/images/dashboard-light.png)

## 功能

- 账号池和自动换号
- Gemini、Claude/GPT 两个额度分组
- 401 令牌刷新、429 额度冷却和失败重放
- 账号状态、额度窗口、事件和请求统计
- 本机 `agy` shim，支持终端模式和 ACP 模式
- 远程 agent、机器 token、会话粘性和中心网关
- 管理员登录、CSRF 防护、机器撤销和会话释放
- SQLite 持久化，Docker Compose 部署
- 无 CGO 的 Go 二进制

## 快速开始

### 前置条件

- Docker Compose v2
- Go 1.27 或更高版本
- 已安装并登录的 `agy`
- 可访问 Google OAuth 和 Cloud Code

macOS 和 Linux 的服务、远程客户端链路都已验证。终端模式的系统 CA 信任步骤仍需按发行版处理。

### 安装 CLI

```bash
git clone https://github.com/riba2534/agy-rotate.git
cd agy-rotate
make install
```

### 初始化并启动本机服务

```bash
agy-rotate setup
make image
make deploy
```

`setup` 会生成部署目录、Compose 文件、环境文件和数据目录。默认服务只监听本机，Web 看板使用 `http://localhost:18120`，代理使用本机的 `18121` 端口。

### 添加账号

打开本机看板，选择添加账号并完成 Google OAuth。也可以使用命令行：

```bash
agy-rotate login --hint user@example.test --note pro-account
```

批量导入 agy 凭据文件：

```bash
agy-rotate import --only user@example.test /path/to/agy-data
```

账号池只接受符合当前订阅要求的账号。账号加入后会先执行一次资格和额度检查。

### 安装本机 shim

```bash
agy-rotate shim install
agy-rotate ca trust
```

之后直接运行：

```bash
agy
agy acp
```

默认情况下，ACP 模式通过 `--cloud_code_endpoint` 接入代理，终端模式在信任 CA 后通过 `HTTPS_PROXY` 接入代理。

可选的 `agy-rotate shim install --endpoint` 适用于支持 `CLOUD_CODE_URL` 的 `agy`。终端通过该变量访问本机 HTTP 端点，无需信任本地 CA，ACP 行为不变。请使用回环地址。运行 `ca trust` 或 `ca untrust` 不会切换此模式。切换到 `--endpoint` 后，此前加入系统信任的本地 CA 不会被自动移除；macOS 可运行 `agy-rotate ca untrust` 清理，Linux 需手动删除对应系统证书并刷新证书库。

本机服务不可用时，shim 会回退到原版 `agy`。临时绕过代理：

```bash
AGY_ROTATE_BYPASS=1 agy
```

### 验证

```bash
agy-rotate doctor
agy-rotate status
agy -p "Reply with exactly: OK"
```

## 中心网关

中心网关让多台机器共用一套账号池。中心机器运行 `agy-rotate serve`，远程机器运行本地 agent。远程机器不会收到账号池中的 refresh token。

### 中心初始化

以下示例使用占位符，请替换为你的 HTTPS 地址和管理员密码：

```bash
agy-rotate setup \
  --remote \
  --public-url https://gateway.example.test \
  --admin-password '<admin-password>' \
  --web-bind 0.0.0.0

make image
make deploy
```

生产环境应让反向代理或 VPN 负责 TLS，并限制中心服务的网络访问。不要把未认证服务直接暴露为开放代理。

### 注册远程机器

在管理后台创建一次性 bootstrap token，或使用部署命令输出的 token。远程机器通过标准输入注册：

```bash
printf '%s' '<bootstrap-token>' | agy-rotate client install \
  --server https://gateway.example.test \
  --token-stdin \
  --name '<machine-name>'
```

安装命令会写入 `~/.config/agy-rotate-client/`，并生成本地 `agy` shim。以后直接运行 `agy` 即可。

远程安装也可加 `--endpoint`，跳过本地 CA 生成、证书包组装和系统信任。终端通过 `CLOUD_CODE_URL` 访问本地 agent。该模式只设置 Cloud Code 端点，若登录等操作需要经中心访问 `www.googleapis.com`，请保留默认安装方式。切换到 `--endpoint` 后，此前安装默认方式时加入系统信任的 CA 不会被自动移除；macOS 可在钥匙串访问中删除对应 CA 及其信任设置（若 `~/.config/agy-rotate-client/ca.pem` 仍在，可先执行 `sudo security remove-trusted-cert -d ~/.config/agy-rotate-client/ca.pem` 移除管理员信任，再在钥匙串访问中删除该证书；如无需保留本机部署的 CA，也可运行 `agy-rotate ca untrust` 一并清理登录钥匙串中的同名 CA），Debian/Ubuntu 可手动删除 `/usr/local/share/ca-certificates/agy-rotate-client.crt` 并运行 `sudo update-ca-certificates --fresh`。

查看中心状态：

```bash
agy-rotate client status
```

### 网关行为

- 会话按机器、session ID 和额度分组固定账号
- 默认 30 分钟没有请求后释放会话租约
- 账号认证失效、验证、停用或额度耗尽时允许换号
- 上游容量不足不会盲目换号
- 远程请求只允许配置的 Cloud Code 主机
- 中心网关通过 `/gateway/v1/forward` 提供流式转发

详细说明见 [远程网关](docs/remote-gateway.md)。

## 工作原理

### 架构图

![架构图](docs/images/architecture-light.svg)

深色版本见 [architecture-dark.svg](docs/images/architecture-dark.svg)。Mermaid 源文件位于 [docs/diagrams](docs/diagrams/)。

### 请求流程

![请求流程](docs/images/request-flow-light.svg)

### 会话时序

![会话时序](docs/images/sequence-light.svg)

### 请求改写

代理只处理允许的 Cloud Code 主机。它会移除 agy 原始 Authorization，换成账号池账号的 access token，并按账号 project 改写请求体中的项目字段。响应头和流式内容会原样返回。

模型请求按模型名分为 Gemini 和 Claude/GPT 两组。每组独立维护当前账号和额度状态。

## 日常运维

```bash
agy-rotate status --all
agy-rotate doctor
agy-rotate ca trust
agy-rotate ca untrust
agy-rotate shim uninstall
```

账号数据位于部署目录的 `data/agy-rotate.db`。数据库包含 refresh token，应按敏感数据保护。升级前请备份数据目录，升级后运行测试请求和 `doctor`。

## 配置

### 服务端环境变量

| 变量 | 用途 |
|---|---|
| `AGY_ROTATE_DATA` | 数据目录 |
| `AGY_ROTATE_WEB_LISTEN` | Web 和网关监听地址 |
| `AGY_ROTATE_PROXY_LISTEN` | 本机代理监听地址 |
| `AGY_ROTATE_PUBLIC_URL` | Web 地址和 OAuth 回调基址 |
| `AGY_ROTATE_PROXY_ADDR` | 页面显示的代理地址 |
| `AGY_ROTATE_CLIENT_ID` | OAuth client ID，空时使用默认 profile |
| `AGY_ROTATE_CLIENT_SECRET` | OAuth client secret |
| `AGY_ROTATE_REMOTE_ENABLED` | 是否启用中心网关 |
| `AGY_ROTATE_ADMIN_PASSWORD_HASH` | 管理员密码哈希 |
| `AGY_ROTATE_BOOTSTRAP_TOKEN` | 首次机器注册 token |
| `AGY_ROTATE_SESSION_IDLE` | 会话租约空闲时间，默认 `30m` |
| `AGY_ROTATE_ALLOWED_TARGETS` | 允许的 Cloud Code 主机列表 |

### 客户端环境变量

| 变量 | 用途 |
|---|---|
| `AGY_ROTATE_CLIENT_DIR` | 客户端配置目录 |
| `AGY_ROTATE_REMOTE_SERVER` | 默认中心地址 |
| `AGY_ROTATE_BYPASS` | 当前进程绕过代理 |
| `AGY_ROTATE_ALLOW_LOGOUT` | 设为 `1` 时允许执行 `agy logout`，默认阻止 |
| `AGY_ROTATE_SESSION_ID` | 为 shim 指定固定会话 ID |

## 命令行

| 命令 | 作用 |
|---|---|
| `agy-rotate serve` | 启动代理、看板、额度轮询和可选网关 |
| `agy-rotate setup` | 生成部署目录和 Compose 文件 |
| `agy-rotate login` | 发起 OAuth 添加账号 |
| `agy-rotate import` | 导入 agy 凭据目录 |
| `agy-rotate status` | 查看账号和额度 |
| `agy-rotate doctor` | 检查服务、代理、CA 和 shim |
| `agy-rotate shim install` | 安装本机 shim |
| `agy-rotate shim uninstall` | 卸载本机 shim |
| `agy-rotate ca trust` | 信任本机 CA |
| `agy-rotate ca untrust` | 移除本机 CA 信任 |
| `agy-rotate client install` | 注册远程机器并安装远程 shim |
| `agy-rotate client status` | 检查中心网关和机器 token |
| `agy-rotate client uninstall` | 删除远程客户端配置和 shim |
| `agy-rotate agent` | 启动本地远程 agent |
| `agy-rotate healthcheck` | 执行容器健康检查 |
| `agy-rotate version` | 打印版本 |

## 管理 API

管理后台接口需要管理员会话和 CSRF token。健康检查可以匿名访问。

| 路径 | 作用 |
|---|---|
| `GET /healthz` | 健康检查 |
| `GET /api/state` | 账号池状态 |
| `POST /api/auth/login` | 管理员登录 |
| `POST /api/auth/logout` | 管理员退出 |
| `GET /api/admin/machines` | 列出机器 |
| `POST /api/admin/machines/{id}/enabled` | 启用或禁用机器 |
| `DELETE /api/admin/machines/{id}` | 删除机器 |
| `GET /api/admin/sessions` | 列出活跃会话 |
| `POST /api/admin/sessions/release` | 释放会话租约 |
| `POST /api/admin/bootstrap` | 生成一次性机器注册 token |

远程客户端接口见 [远程网关](docs/remote-gateway.md)。

## 安全边界

- refresh token 和 access token 不进入客户端 API 响应
- machine token 只在注册响应中返回一次，客户端以 `0600` 文件保存
- 管理员密码只保存为 PBKDF2-SHA256 哈希
- 管理写操作需要 CSRF token
- 远程转发限制目标主机和相对路径
- 请求体有大小限制，日志不记录请求体和 token
- 本机 MITM CA 只允许 Cloud Code 域名
- 默认不允许浏览器网页通过代理消耗额度

完整安全说明见 [docs/security.md](docs/security.md)。漏洞报告请阅读 [SECURITY.md](SECURITY.md)。

## 故障排查

先运行：

```bash
agy-rotate doctor
agy-rotate client status
```

常见问题：

- **看板打不开**。检查容器状态、`AGY_ROTATE_WEB_LISTEN` 和 Compose 端口绑定。
- **ACP 没有走账号池**。确认调用的是 shim 路径，并检查 `agy acp` 是否被显式配置成旧的绝对路径。
- **终端模式证书错误**。重新运行 `agy-rotate ca trust`，确认系统信任的是当前部署目录生成的 CA。
- **远程 agent 返回 401**。机器已被禁用、token 已删除或客户端 token 文件损坏。重新注册机器。
- **账号显示需验证**。完成 Google 要求的验证后，在看板重新检查账号。
- **所有账号都不可用**。检查额度、订阅资格和账号状态，确认上游没有地区或服务条款限制。

更多排查步骤见 [docs/troubleshooting.md](docs/troubleshooting.md)。

## 开发

```bash
make test
make vet
make build
make image
```

项目结构、测试策略和本地开发流程见 [docs/development.md](docs/development.md)。提交代码前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

本项目使用 [MIT License](LICENSE)。行为准则见 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
