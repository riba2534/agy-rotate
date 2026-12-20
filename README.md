# agy-rotate

Google Antigravity CLI（`agy`）的多账号池。多个 Pro 账号共用一个本地代理：每个请求由代理换上池里某个账号的令牌，某个账号的额度快用完、被限流或失效时自动换到下一个号，使用时不用重新登录，也感觉不到换号。Web 看板显示每个账号的状态和剩余额度。

## 工作原理

```
agy（终端模式）  ── HTTPS_PROXY ──┐
agy acp（ACP 模式）── --cloud_code_endpoint ──┤
                                    ▼
                    agy-rotate 代理 127.0.0.1:18121
                    · 只拦截 daily-cloudcode-pa / cloudcode-pa，其余域名原样转发
                    · 按请求选账号，替换 Authorization
                    · 401 刷新令牌后重发；429 换号重发
                                    │
                    账号池（SQLite）── 后台查询额度、刷新令牌
                                    │
                    看板 http://127.0.0.1:18120
```

- **两个额度分组**：Pro 号的额度分“Gemini 组”和“Claude/GPT 组”，每组有 5 小时和每周两个窗口。代理按请求里的模型判断分组，两个分组各自有一个当前账号。
- **换号规则**：当前账号该组剩余（两个窗口取较小值）低于阈值（默认 10%）时，换到剩余最多的账号；所有账号都低于阈值时继续用当前账号，直到用完。上游返回 429 时按它给的等待时间冷却该账号，并立即用别的账号重发同一个请求；没给等待时间的 429 先冷却 60 秒，再查一次额度确定恢复时间。服务端容量不足（与账号无关）时不换号。
- **额度刷新**：推理请求成功后最多每分钟刷新一次该账号的额度；其余账号每 30 分钟刷新一次；要求人工验证的账号每 6 小时复查一次。
- **终端模式**用本地 CA 做 TLS 中间人。CA 带名称约束，只能为 `daily-cloudcode-pa.googleapis.com` 和 `cloudcode-pa.googleapis.com` 签发证书，签别的域名会被系统拒绝。**ACP 模式**不需要 CA。

## 安装（本机 Docker Compose）

需要 Go 1.27+ 和 Docker。本机已经安装并登录过 `agy`（用来探测 OAuth client secret）。

```bash
make install                 # 安装宿主机 CLI 到 $(go env GOPATH)/bin/agy-rotate
agy-rotate setup             # 生成 ~/.config/agy-rotate-docker：compose.yaml、.env（0600）、data/
make deploy                  # 构建镜像 agy-rotate:local 并启动服务
agy-rotate doctor            # 检查服务、代理、CA 信任、包装脚本
```

所有部署文件都在 `~/.config/agy-rotate-docker/`：

| 文件 | 内容 |
|---|---|
| `compose.yaml` | 服务定义，端口只发布到 127.0.0.1 |
| `.env` | OAuth client secret、容器运行用户（0600） |
| `data/agy-rotate.db` | 账号库，含 refresh_token（0600） |
| `data/ca.pem`、`data/ca.key` | 本地 CA 证书和私钥（私钥 0600） |

升级：在仓库里 `git pull && make deploy`。

## 添加账号

- **看板**：打开 http://127.0.0.1:18120 ，点“添加账号”，在浏览器里登录 Google 并授权。
- **命令行**：`agy-rotate login --hint 邮箱 --note 备注`。
- **批量导入**已有凭据：`agy-rotate import [--notes 备注.json] [--exclude 邮箱,…] <目录>`，目录下是 `accounts/<邮箱>.token.json`（agy 凭据文件格式）。

被 Google 要求人工验证的账号会显示为“需验证”，看板上有“去验证”链接；在手机或浏览器上完成验证后点“重新检查”，账号会恢复为可用。

## 接入 agy

```bash
agy-rotate shim install      # 生成 ~/.local/bin/agy（PATH 需排在原版 agy 前面）
agy-rotate ca trust          # 终端模式需要：把本地 CA 加入登录钥匙串（会弹出系统密码框）
```

包装脚本的行为：

- 服务在线时：`agy acp …` 自动加 `--cloud_code_endpoint http://127.0.0.1:18121`；CA 已受信任时，终端模式的 `agy` 自动设置 `HTTPS_PROXY`。
- 服务不在线、或设置了 `AGY_ROTATE_BYPASS=1` 时，直接运行原版 agy。

agy 自己登录的账号保持不变，只用于 `aicode.googleapis.com` 的配置拉取；对话请求一律使用池里的账号。

## 命令

| 命令 | 说明 |
|---|---|
| `serve` | 运行代理、看板和后台轮询（容器默认命令） |
| `setup` | 生成部署目录，探测 client secret |
| `status [--all]` | 列出账号状态和四个额度窗口 |
| `login` / `import` | 添加账号 |
| `ca trust` / `ca untrust` | 管理本地 CA 的系统信任（macOS） |
| `shim install` / `shim uninstall` | 管理 agy 包装脚本 |
| `doctor` | 诊断 |

环境变量 `AGY_ROTATE_SERVER`（默认 `http://127.0.0.1:18120`）、`AGY_ROTATE_PROXY`（默认 `127.0.0.1:18121`）指定宿主机命令连接的服务。

## 账号状态

| 状态 | 含义 | 处理 |
|---|---|---|
| 可用 | 参与轮换 | - |
| 需验证 | Google 要求人工验证（手机扫码、自拍） | 打开验证链接完成后点“重新检查” |
| 需重新授权 | refresh_token 失效 | 重新添加账号 |
| 已停用 | 因违反服务条款被停用 | - |
| 检查失败 | 连续 3 次检查遇到网络等临时错误 | 自动重试 |
| 已禁用 | 在看板上手动禁用 | 看板上启用 |

## 安全

- 令牌只保存在 `data/agy-rotate.db`，不写日志、不出现在任何接口响应里。
- 看板和代理只监听 127.0.0.1。看板校验 Host 头（防 DNS rebinding），改状态的接口要求自定义请求头 `X-Agy-Rotate: 1`（防跨站请求）。代理拒绝带 `Origin`、`Sec-Fetch-*` 头的请求，网页无法借本地代理消耗额度。
- 本地 CA 只能签发两个 cloudcode-pa 域名的证书，私钥只在 `data/` 里。`agy-rotate ca untrust` 可以撤销信任。

## 开发

```bash
make test     # go test -race ./...
make vet      # gofmt + go vet
make build    # bin/agy-rotate
```

目录：`cmd/agy-rotate`（CLI 与接线）、`internal/model`（共享类型与纯函数）、`internal/googleapi`（OAuth 与 Cloud Code 接口）、`internal/store`（SQLite）、`internal/pool`（选号、冷却、额度轮询）、`internal/proxy` 与 `internal/certs`（代理与本地 CA）、`internal/web`（看板）、`deploy/`（compose 与包装脚本模板）。
