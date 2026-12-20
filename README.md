<p align="center">
  <img src="docs/images/logo.svg" alt="agy-rotate Logo" width="128" />
</p>

<h1 align="center">agy-rotate</h1>

<p align="center">
  <strong>Google Antigravity CLI 的多账号池：额度快用完时自动换号，用的时候感觉不到</strong>
  <br />
  多个付费 Pro 账号共用一个本地代理：agy 发往 Google 的请求在代理里换上池里账号的令牌；Web 看板实时显示每个号的剩余额度。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Go-1.27-00ADD8?style=for-the-badge&logo=go&logoColor=white" alt="Go 1.27" />
  <img src="https://img.shields.io/badge/Docker-Compose-2496ED?style=for-the-badge&logo=docker&logoColor=white" alt="Docker Compose" />
  <img src="https://img.shields.io/badge/SQLite-pure%20Go-003B57?style=for-the-badge&logo=sqlite&logoColor=white" alt="SQLite（纯 Go）" />
  <img src="https://img.shields.io/badge/Antigravity-CLI-4285F4?style=for-the-badge&logo=google&logoColor=white" alt="Antigravity CLI" />
  <img src="https://img.shields.io/badge/Platform-macOS-111827?style=for-the-badge&logo=apple&logoColor=white" alt="macOS" />
</p>

<p align="center">
  <a href="#agy-rotate-是什么">介绍</a> ·
  <a href="#功能总览">功能</a> ·
  <a href="#工作原理">原理</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#日常使用">日常使用</a> ·
  <a href="#换号规则">换号规则</a> ·
  <a href="#命令行">命令行</a> ·
  <a href="#配置">配置</a> ·
  <a href="#安全设计">安全</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#开发与测试">开发</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-dark.png" />
    <img src="docs/images/dashboard-light.png" alt="agy-rotate 看板：两个额度分组的当前账号、每个号四个额度窗口的剩余比例和重置时间、冷却倒计时、最近换号事件" width="880" />
  </picture>
  <br />
  <sub>看板截图（演示数据）</sub>
</p>

---

## agy-rotate 是什么

Google Antigravity CLI（`agy`）一次只能登录一个账号。手里有好几个 Google AI Pro 号时，一个号的额度用完就得退出、换号、重新登录，正在进行的对话也会被打断。

agy-rotate 把这些付费 Pro 号放进一个**账号池**，在本机起一个代理。`agy` 发往 Google Cloud Code 的请求（对话、模型列表、额度）都经过这个代理：代理把请求里 `agy` 自己的令牌换成池里某个号的令牌，再发给 Google，响应原样交还给 `agy`。当前号的额度快用完、被限流或失效时，代理自动换到下一个号，额度用尽的请求直接用新号重发。`agy` 自己登录的账号保持不变，你照常使用 `agy` 和 `agy acp`，不用重新登录，也感觉不到换号。

服务用 Docker Compose 常驻在本机，自带一个 Web 看板，显示每个号的状态、剩余额度、冷却和最近的换号记录。

### 为什么用 agy-rotate

- **授权一次，长期可用** — 每个号只在浏览器里授权一次，之后由服务自己刷新令牌。
- **换号不打断对话** — 对话上下文由 `agy` 随每个请求发送，换号只换令牌和请求里的 project 字段；额度用尽的请求自动换号重发，同一个会话照常继续。
- **两个额度分组分开选号** — Pro 号的 Gemini 额度和 Claude/GPT 额度分开计算，两组各有自己的当前号，一组用完不影响另一组。
- **剩余额度一目了然** — 每个号 4 个额度窗口的剩余比例、重置时间、冷却倒计时都在看板上。
- **服务停了也不影响使用** — 包装脚本每次先探测代理，服务不在线就直接运行原版 `agy`。
- **令牌不出本机** — 令牌只存在本地 SQLite，不写日志、不出现在任何接口响应里；本地 CA 只能给 cloudcode-pa 的两个 Google 域名签证书。

## 功能总览

| 模块 | 主要能力 |
|---|---|
| **换号** | Gemini 组、Claude/GPT 组各有一个当前号；剩余降到阈值（默认 10%）及以下时切到剩余最多的号；所有号都不高于阈值时继续用当前号，直到用完 |
| **重发** | 429 按上游给的恢复时间冷却该号，立刻用别的号重发同一个请求；401 先刷新令牌再试；要求人工验证、违反服务条款的号自动移出轮换 |
| **额度** | 每个号两组 × 两个窗口（5 小时、每周）的剩余比例和重置时间；用过的号最多每分钟刷新一次，其余每 30 分钟刷新一次 |
| **看板** | 当前号、额度进度条、冷却倒计时、24 小时请求数、最近事件；手动设为当前、禁用、重新检查、刷新额度、调整阈值；不可用账号默认折叠；跟随系统深色模式 |
| **接入** | ACP 模式用 `--cloud_code_endpoint` 直连代理，不需要证书；终端模式用 `HTTPS_PROXY`，加一张带名称约束的本地 CA |
| **包装** | `~/.local/bin/agy` 包装脚本：服务在线自动接入代理，不在线回退原版 `agy`，设置 `AGY_ROTATE_BYPASS` 临时绕过 |
| **账号** | 只接受付费订阅（Google AI Pro、Ultra），试用版和免费号在添加时拒绝；在看板或命令行发起浏览器 OAuth 授权；批量导入 `agy` 凭据文件；添加或导入时写备注；启用、禁用、删除 |
| **部署** | 一个 Go 静态二进制（纯 Go SQLite，不需要 CGO）；Docker Compose 运行，端口只发布到 127.0.0.1 |

## 工作原理

### 整体结构

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.svg" />
    <img src="docs/images/architecture-light.svg" alt="agy-rotate 系统架构：你的电脑（终端、编辑器、包装脚本、agy 进程、钥匙串、部署目录、浏览器、命令行）、agy-rotate 容器（代理、看板与 API、账号池）和 Google（Cloud Code、OAuth、其他服务）之间的调用、信任与挂载关系" />
  </picture>
  <br />
  <sub>查看大图：<a href="docs/images/architecture-light.svg">浅色</a> · <a href="docs/images/architecture-dark.svg">深色</a></sub>
</p>

两种接入方式的区别：

- **ACP 模式（`agy acp`）**：agy 支持用 `--cloud_code_endpoint` 指定 Cloud Code 的地址，包装脚本把它指向本机代理。agy 用 HTTP 把请求发给代理，代理再用 HTTPS 发给 Google，不需要证书。agy 发往其他域名的请求直接出去，不经过代理。
- **终端模式（`agy`）**：agy 只认 `HTTPS_PROXY`，所有 HTTPS 连接都会先到代理。代理只解开两个 cloudcode-pa 域名的 TLS（用本地 CA 签发的证书，所以要先 `ca trust`），其他域名的连接原样转发，不解开。

### 请求经过代理时改了什么

| 请求里的内容 | 代理怎么处理 |
|---|---|
| 目标地址 | 只改写发往 `daily-cloudcode-pa.googleapis.com`、`cloudcode-pa.googleapis.com` 的请求 |
| `Authorization` 请求头 | 去掉 agy 自己的令牌，换成池里账号的 access token |
| 用哪个号 | 对话请求（`streamGenerateContent`、`generateContent`）按模型名分组，用该组的当前号；模型列表、额度、账号检查等其他请求用 Gemini 组的当前号 |
| 请求体里的 `project` | 和所选账号的 project 不同时改成该账号的；目前 Pro 号都是 `aicode-consumers`，实际不变 |
| 对话内容、模型名、参数、`User-Agent` 等其他请求头 | 原样转发 |
| Google 的响应 | 原样（流式）交还给 agy；响应开始前出错（例如 429）才会换号重发 |

所以 agy 以为自己在用自己登录的号，Google 收到的却是池里号的请求：agy 界面上的 “Account” 仍显示 agy 自己的号，而 `/quota` 里的额度、能用的模型都来自池里的号（见[日常使用](#日常使用)）。

### 一次请求的完整链路

从运行 `agy` 到拿到回复，包装脚本和代理里的每个判断、分支，以及出错时的换号重发回路：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/request-flow-dark.svg" />
    <img src="docs/images/request-flow-light.svg" alt="一次请求的完整链路：包装脚本判断是否接入代理，代理按目标域名分流、按分组选号、取令牌并改写请求，再按 Google 的响应原样返回或换号重发" />
  </picture>
  <br />
  <sub>查看大图：<a href="docs/images/request-flow-light.svg">浅色</a> · <a href="docs/images/request-flow-dark.svg">深色</a></sub>
</p>

### 时序：一次会话里发生了什么

启动、加载额度、正常对话、额度用尽换号、令牌被拒后刷新、后台轮询六个阶段里，各方之间的消息顺序：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/sequence-dark.svg" />
    <img src="docs/images/sequence-light.svg" alt="时序图：启动、加载账号与额度、正常对话、额度用尽换号重发、令牌被拒后刷新重发、后台轮询六个阶段的消息顺序" />
  </picture>
  <br />
  <sub>查看大图：<a href="docs/images/sequence-light.svg">浅色</a> · <a href="docs/images/sequence-dark.svg">深色</a></sub>
</p>

## 快速开始

需要 **Docker**（Compose v2）、**Go 1.27+**，并且本机已经安装、登录过 `agy`：agy 启动时需要有一个自己登录的账号，免费号也可以，它的模型请求会被换成池里的号；`setup` 也要从 `agy` 程序里探测 OAuth client secret（也可以用环境变量 `AGY_ROTATE_CLIENT_SECRET` 直接提供）。目前只在 macOS 上验证过；终端模式的 CA 信任（`ca trust`）用的是 macOS 钥匙串。

### 1. 部署服务

```bash
git clone git@github.com:riba2534/agy-rotate.git && cd agy-rotate
make install        # 安装宿主机 CLI 到 $(go env GOPATH)/bin/agy-rotate
agy-rotate setup    # 生成 ~/.config/agy-rotate-docker：compose.yaml、.env（0600）、data/
make deploy         # 构建镜像 agy-rotate:local 并启动服务
```

### 2. 添加账号

| 方式 | 操作 |
|---|---|
| 看板 | 打开 [http://127.0.0.1:18120](http://127.0.0.1:18120)，点「添加账号」，在浏览器里登录 Google 并授权 |
| 命令行 | `agy-rotate login --hint 邮箱 --note 备注` |
| 批量导入 | `agy-rotate import [参数] <目录>`，目录下是 `accounts/<邮箱>.token.json`（`agy` 凭据文件格式）；`--notes`、`--exclude`、`--only` 要写在目录前面 |

账号池只接受付费订阅（Google AI Pro、Ultra）。添加和导入时服务会先查订阅：试用版（订阅名称是 “Google AI Pro · Trial”）和免费号不会加入，导入时会逐个列出跳过的账号和原因。试用版在 Antigravity 里没有 Neon、Carbon 和 Claude 模型，额度也只有 Gemini 组。

被 Google 要求人工验证的号会显示为「需验证」，看板上有「去验证」链接（没看到链接时先点一次「重新检查」获取）。在手机或浏览器上完成验证后点「重新检查」，账号就会恢复为可用，不需要重新授权。

### 3. 接入 agy

```bash
agy-rotate shim install   # 生成 ~/.local/bin/agy，PATH 里要排在原版 agy 前面（which -a agy 第一行应是它）
agy-rotate ca trust       # 终端里直接用 agy 需要这一步：信任本地 CA，macOS 会弹出系统密码框
```

`ca trust` 成功后，包装脚本自动切到终端模式，已经打开的终端不用重开。只在编辑器里用 `agy acp` 的话可以跳过这一步。

| 用法 | 怎么接入代理 | 需要信任 CA |
|---|---|---|
| `agy acp`（编辑器、Agent 客户端） | 包装脚本自动加 `--cloud_code_endpoint http://127.0.0.1:18121` | 不需要 |
| `agy`（终端交互） | 包装脚本设置 `HTTPS_PROXY`，代理只解开两个 cloudcode-pa 域名的 TLS 来换令牌 | 需要；`ca trust` 成功后，默认位置的包装脚本自动切到这个模式 |

`agy` 自己登录的账号保持不变，只用于两个 cloudcode-pa 域名以外的请求（例如 `aicode.googleapis.com` 的配置拉取）；模型请求一律使用池里的账号。

### 4. 确认已经生效

```bash
agy-rotate doctor                  # 看板、代理、账号、CA 信任、包装脚本五项都应显示「正常」
agy -p "Reply with exactly: OK"    # 终端模式下正常回复
agy-rotate status                  # 当前号的「24h 请求」会增加
```

### 5. 更新

```bash
git pull && make install && make deploy
```

账号库在 `~/.config/agy-rotate-docker/data/`，重建容器不会丢数据。

## 日常使用

- **直接用**：终端里输入 `agy`，编辑器、Agent 客户端里照常用 `agy acp`，不需要任何额外操作，也不用管换号。
- **服务停了**：包装脚本每次启动先探测代理（1 秒超时），不在线就直接运行原版 `agy`，用的是 agy 自己登录的号。
- **临时不走账号池**：`AGY_ROTATE_BYPASS=1 agy …`。

### 怎么看真正在用哪个号

| 在哪看 | 显示的是 |
|---|---|
| agy 界面里的 “Account” | agy 自己登录的号，不会随换号变化 |
| agy 的 `/quota` 额度 | 池里 Gemini 组当前号的额度（两个分组都显示这个号的） |
| 看板顶部两张卡片、`agy-rotate status` 前两行 | 两个分组各自真正在用的号 |
| 看板账号表 | 当前号那一行标着「Gemini 当前」「Claude/GPT 当前」 |

换号发生时，看板的「最近事件」里会出现「换号」「冷却」记录，例如 “Gemini 组：pro01@… 剩余 6%，低于阈值 10%，切到 pro02@…（剩余 88%）”。

### 手动干预

| 想做的事 | 操作 |
|---|---|
| 指定某个号 | 看板上点这个号的「设为当前」 |
| 让某个号暂时不参与轮换 | 看板上点「禁用」，之后点「启用」恢复 |
| 改换号时机 | 看板顶部修改换号阈值（0–90%，默认 10%） |
| 立即刷新额度、重新检查状态 | 看板上点「刷新额度」「重新检查」，或右上角「全部刷新」 |

## 换号规则

### 两个额度分组

Pro 号的额度分两组，每组有 5 小时和每周两个窗口，一组的剩余取两个窗口中较小的那个。代理按请求里的模型名判断分组：

| 分组 | 模型 | 额度窗口 |
|---|---|---|
| Gemini 组 | `gemini-*` 以及其他模型 | `gemini-5h`、`gemini-weekly` |
| Claude/GPT 组 | `claude-*`、`gpt-*` | `3p-5h`、`3p-weekly` |

### 什么时候换号

- 当前号该组剩余降到阈值及以下时，切到剩余最多的可用号。阈值默认 10%，可以在看板上改（0–90%）。
- 所有号都不高于阈值时，继续用当前号，直到用完。
- 在看板上点「设为当前」可以手动指定。

### 上游返回错误时

| 上游响应 | 处理 |
|---|---|
| 429，带恢复时间（`RetryInfo`、`quotaResetDelay`、`Retry-After` 等） | 该号该组冷却到恢复时间，立刻用别的号重发同一个请求 |
| 429，没有恢复时间 | 先冷却 60 秒并换号重发，再查一次额度；该组确实用尽时把冷却延长到窗口重置 |
| 429，服务端容量不足 | 与账号无关，不换号，原样返回 |
| 401 | 强制刷新令牌，用同一个号重发一次；仍是 401 就冷却 5 分钟并换号 |
| 403 要求人工验证、违反服务条款 | 标记为「需验证」「已停用」，移出轮换并换号重发 |
| 网络错误 | 换一个号重试一次 |
| 503 等 5xx | 上游的全局问题，不换号、不冷却，原样返回 |

一个请求最多换 12 轮账号（401 后用同一个号的那次重发不计入）；累计有两个号返回没有恢复时间的 429 时停止重发；响应已经开始流式返回后不再重发。不消耗额度的请求（例如 `loadCodeAssist`）遇到 429 直接换号重试，遇到 401 先刷新令牌用同一个号重发、仍失败再换号，都不触发冷却。

### 额度刷新

| 时机 | 刷新方式 |
|---|---|
| 推理请求成功后 | 该号最多每分钟刷新一次 |
| 后台轮询 | 每个可用号每 30 分钟一次；用尽的窗口过了重置时间后，下一轮（每分钟一轮）就刷新 |
| 「需验证」「检查失败」的号 | 每 6 小时自动复查一次 |

### 账号状态

| 状态 | 含义 | 处理 |
|---|---|---|
| 可用 | 参与轮换 | — |
| 需验证 | Google 要求人工验证（手机扫码、自拍） | 打开验证链接完成后点「重新检查」 |
| 需重新授权 | refresh_token 失效 | 重新添加这个账号 |
| 已停用 | 因违反服务条款被停用 | 不会自动恢复；在看板上点「重新检查」或重新添加这个账号 |
| 检查失败 | 连续 3 次检查遇到网络等临时错误 | 自动重试 |
| 已禁用 | 在看板上手动禁用 | 在看板上启用 |

## 命令行

| 命令 | 说明 |
|---|---|
| `agy-rotate serve` | 运行代理、看板和额度轮询（Docker 镜像的默认命令） |
| `agy-rotate setup` | 生成部署目录，探测 client secret；可选 `--dir`、`--image`、`--tz`（时区默认 `Asia/Singapore`） |
| `agy-rotate login` | 在浏览器里授权一个新账号；`--hint` 预填邮箱，`--note` 写备注，`--no-open` 只打印链接 |
| `agy-rotate import [参数] <目录>` | 批量导入 `agy` 凭据文件；`--notes` 备注文件，`--exclude`、`--only` 按邮箱筛选，参数写在目录前面 |
| `agy-rotate status` | 列出账号状态和四个额度窗口；`--all` 包括不可用的号 |
| `agy-rotate ca trust` | 把本地 CA 加入 macOS 登录钥匙串并信任；`ca untrust` 撤销 |
| `agy-rotate shim install` | 安装 `~/.local/bin/agy` 包装脚本；`shim uninstall` 卸载 |
| `agy-rotate doctor` | 检查服务、代理、CA 信任和包装脚本 |
| `agy-rotate healthcheck` | 检查本机服务是否健康（容器健康检查用） |
| `agy-rotate version` | 打印版本 |

## 配置

### 部署目录

所有部署文件都在 `~/.config/agy-rotate-docker/`：

| 文件 | 内容 |
|---|---|
| `compose.yaml` | 服务定义，端口只发布到 127.0.0.1 |
| `.env` | OAuth client secret、容器运行用户（0600） |
| `data/agy-rotate.db` | 账号库，含 refresh_token（0600） |
| `data/ca.pem`、`data/ca.key` | 本地 CA 证书和私钥（私钥 0600） |

### 环境变量

服务端（`compose.yaml` 已经设置好，一般不用改；容器内监听 0.0.0.0，宿主机只把端口发布到 127.0.0.1）：

| 变量 | 用途 | compose 里的值 |
|---|---|---|
| `AGY_ROTATE_DATA` | 数据目录（账号库、CA） | `/data`（挂载 `./data`） |
| `AGY_ROTATE_WEB_LISTEN` | 看板监听地址 | `0.0.0.0:18120` |
| `AGY_ROTATE_PROXY_LISTEN` | 代理监听地址 | `0.0.0.0:18121` |
| `AGY_ROTATE_PUBLIC_URL` | 浏览器访问看板的地址，OAuth 回调基于它 | `http://127.0.0.1:18120` |
| `AGY_ROTATE_PROXY_ADDR` | 看板接入说明里显示的代理地址 | `127.0.0.1:18121` |
| `AGY_ROTATE_CLIENT_SECRET` | `agy` 的 OAuth client secret | 来自 `.env`，由 `setup` 探测写入 |

直接运行 `agy-rotate serve`（不用 Docker）时，两个监听地址默认是 `127.0.0.1:18120` 和 `127.0.0.1:18121`，数据目录默认是 `~/.config/agy-rotate-docker/data`。

宿主机：

| 变量 | 用途 | 默认值 |
|---|---|---|
| `AGY_ROTATE_SERVER` | CLI 连接的看板地址 | `http://127.0.0.1:18120` |
| `AGY_ROTATE_PROXY` | CLI 使用的代理地址，`shim install` 时写进包装脚本 | `127.0.0.1:18121` |
| `AGY_ROTATE_BYPASS` | 设为任意非空值（如 `1`）时，本次运行不走代理，直接用原版 `agy` | 空 |

## 安全设计

- **令牌只在本地**：refresh_token 和 access token 只保存在 `data/agy-rotate.db`（文件 0600、目录 0700），不写日志、不出现在任何接口响应里；上游错误信息先脱敏再记录。
- **默认只监听本机**：本地模式的看板和代理只发布到 127.0.0.1。远程中心模式只把看板绑定到明确指定的 IPv4 内网地址，代理仍只发布到 127.0.0.1，并要求通过 HTTPS 管理后台登录。看板校验 Host 头，防止 DNS rebinding；修改状态的接口要求请求头 `X-Agy-Rotate: 1`，防止跨站请求；OAuth 回调由一次性 state 和 PKCE 保护。
- **网页无法借用代理**：代理拒绝带 `Origin`、`Sec-Fetch-*` 头的请求，浏览器里的网页不能通过本地代理消耗额度。
- **只拦截两个域名**：代理只解开 `daily-cloudcode-pa.googleapis.com` 和 `cloudcode-pa.googleapis.com` 的 TLS，其他域名原样转发。
- **受限的本地 CA**：CA 带关键名称约束，只允许上面两个域名（及其子域名），并排除所有 IP 地址；私钥只在 `data/` 里。`agy-rotate ca untrust` 一条命令撤销信任。
- **密钥不进仓库**：OAuth client secret 在 `setup` 时从本机的 `agy` 探测（也可以用环境变量提供），只写进 `.env`（0600）。

## 中心网关和远程机器

中心服务可以把看板地址同时作为远程网关入口。Compose 中设置 `AGY_ROTATE_REMOTE_ENABLED=true`，并把 `AGY_ROTATE_PUBLIC_URL` 设置成 reverse proxy 暴露的 HTTPS 地址。远程机器使用一次性注册 token 安装本地 agent 和 `agy` 包装脚本，之后直接运行 `agy` 即可。远程 agent 只通过 HTTPS 流式请求访问中心，不会拿到账号池里的 refresh token。

中心首次部署可以直接运行 `agy-rotate setup --remote --public-url https://agy.home.example:23333 --admin-password '初始密码' --web-bind 192.0.2.10 --web-port 18130 --proxy-port 18131`。其中 `--web-bind` 只应填写中心机器的内网 IPv4 地址，reverse proxy 反代到这个地址，不能改成 `0.0.0.0`。

建议的安装形式如下，token 通过标准输入传入，避免出现在 shell 历史里：

```bash
printf '%s' "$AGY_ROTATE_REGISTER_TOKEN" | agy-rotate client install \
  --server https://agy.home.example:23333 --token-stdin --name laptop
```

客户端配置和 machine token 位于 `~/.config/agy-rotate-client/`，token 文件权限为 0600。机器被撤销后，本地 agent 会收到 401，运行 `agy-rotate client install` 重新注册即可。

中心网关相关环境变量如下：

| 变量 | 用途 | 默认值 |
|---|---|---|
| `AGY_ROTATE_REMOTE_ENABLED` | 开启远程网关接口 | `false` |
| `AGY_ROTATE_PUBLIC_URL` | 管理后台、OAuth 回调和远程客户端使用的公开 HTTPS 地址 | 本机 HTTP 地址 |
| `AGY_ROTATE_SESSION_IDLE` | 会话租约空闲释放时间 | `30m` |
| `AGY_ROTATE_ALLOWED_TARGETS` | 允许转发的 Cloud Code 主机 | `daily-cloudcode-pa.googleapis.com` |
| `AGY_ROTATE_ADMIN_PASSWORD_HASH` | 管理后台 PBKDF2-SHA256 密码哈希 | 必填（远程模式） |
| `AGY_ROTATE_BOOTSTRAP_TOKEN` | 首次机器注册 token，注册成功后只使用一次 | 自动生成 |

远程管理后台必须通过 HTTPS 暴露，并使用管理员密码登录。不要把中心服务直接暴露成无认证的开放代理。

## 常见问题

**会影响 `agy` 自己登录的账号吗？** 不会。代理不碰那个账号，它只用于两个 cloudcode-pa 域名以外的请求（例如 `aicode.googleapis.com` 的配置拉取）；模型请求一律换成池里账号的令牌。

**agy 里显示的 Account 是我自己登录的号，真的在用池里的号吗？** 是。“Account” 那一行来自 agy 本机保存的登录信息，代理改不了；但 agy 发往 Cloud Code 的请求都换成了池里号的令牌，所以 `/quota` 显示的是池里当前号的额度，自己登录的免费号也能用 Neon、Claude。真正在用哪个号，看看板或 `agy-rotate status`。

**编辑器里的 agy 没走账号池？** 检查编辑器里配置的 agy 路径：写成 `/opt/homebrew/bin/agy` 这类原版的绝对路径会绕过包装脚本，改成 `agy` 或 `~/.local/bin/agy`；也可以在编辑器里直接配置 `agy acp --cloud_code_endpoint http://127.0.0.1:18121`。

**服务停了，`agy` 还能用吗？** 能。包装脚本每次启动先探测代理（1 秒超时），不在线就直接运行原版 `agy`。

**换号后对话上下文会丢吗？** 不会。上下文由 `agy` 随每个请求发送，换号只换令牌和请求里的 project 字段，对话内容原样转发。实测同一个 ACP 会话中途换号，模型仍然记得前几轮的内容。

**为什么终端模式要信任证书，ACP 模式不用？** `agy acp` 支持 `--cloud_code_endpoint`，请求直接发给本机代理；终端模式只能通过 `HTTPS_PROXY`，代理要解开 TLS 才能换令牌。

**账号显示「需验证」怎么办？** 在看板上展开「不可用账号」，点「去验证」（没有这个链接时先点一次「重新检查」），在手机或浏览器上完成 Google 的验证，再回来点「重新检查」。

**怎么临时不走代理、或者完全卸载？** 临时绕过用 `AGY_ROTATE_BYPASS=1 agy …`。完全卸载依次运行 `agy-rotate shim uninstall`、`agy-rotate ca untrust`，再停掉 `~/.config/agy-rotate-docker` 里的服务。

## 开发与测试

```bash
make test     # go test -race ./...
make vet      # gofmt + go vet
make build    # 输出 bin/agy-rotate
make image    # 构建镜像 agy-rotate:local
```

| 目录 | 内容 |
|---|---|
| `cmd/agy-rotate` | CLI 入口：`serve` 的组件接线和宿主机命令 |
| `internal/model` | 共享类型、额度分组、上游错误分类 |
| `internal/googleapi` | OAuth、`loadCodeAssist`、额度查询、client secret 探测 |
| `internal/store` | SQLite 存储与迁移 |
| `internal/pool` | 选号、冷却、额度轮询、账号管理 |
| `internal/proxy` | 代理：TLS 中间人、endpoint 模式、换号重发 |
| `internal/certs` | 本地 CA 与叶子证书 |
| `internal/web` | 看板页面与 API |
| `internal/fsutil` | 原子写文件 |
| `deploy` | `compose.yaml` 与包装脚本模板 |
| `docs/diagrams` | README 里三张图的生成脚本 |

手工用 curl 测代理时，要带上 agy 的 `User-Agent`（形如 `antigravity/cli/<版本> (aidev_client; …)`）。代理原样转发这个请求头，用 curl 默认的 User-Agent，Google 会回 403 `SUBSCRIPTION_REQUIRED`，这不是账号的问题。

README 里的架构图、请求链路图和时序图由 `docs/diagrams/build.py` 生成（只用 Python 标准库），改图后运行 `uv run python3 docs/diagrams/build.py`，会重新写出 `docs/images/` 下浅色、深色两套 SVG。
