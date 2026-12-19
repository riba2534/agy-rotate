# agy-rotate — Antigravity CLI 多账号池

`agy`（Antigravity CLI）一次只登录一个 Google 账号。这个工具把每个账号的登录凭证存一份，当前账号的额度用完时，自动把另一个账号的凭证换进 `agy` 的凭证文件，后面新启动的 `agy` 就用新账号，**不用重新登录**。另有终端命令和本机网页来管理账号池，类似 AsterGate 控制台里的账号页。

```
            ┌──────────── agy-rotate 守护进程（systemd --user，127.0.0.1:18120）────────────┐
            │ ① 每 5s 看凭证文件：老 agy 进程写回别的账号 → 先把它的新 token 收回账号池，再恢复当前账号 │
            │ ② 每 15s 扫 agy 日志：出现 429 / RESOURCE_EXHAUSTED → 立刻复查一次当前账号额度          │
            │ ③ 每 10 分钟（±10% 抖动）查当前账号额度：用尽 → 选下一个有额度的账号 → 换凭证             │
            └───────┬───────────────────────────────────────────────┬──────────────────────┘
                    │ 原子写（0600，与 agy 同格式）                     │ 只读接口：token 刷新 / loadCodeAssist /
                    ▼                                               ▼ retrieveUserQuotaSummary（与 agy 同一出网代理）
 ~/.gemini/antigravity-cli/antigravity-oauth-token          Google（不发任何推理请求）
                    ▲
                    │ 启动时读一次，之后每小时自己刷新并写回
                  agy（官方二进制，推理请求全部由它自己发）
```

## 适用前提

- 已安装并登录过 `agy`（Antigravity CLI），并且 **agy 用文件存凭证**：存在 `~/.gemini/antigravity-cli/antigravity-oauth-token` 这个文件，agy 日志（`~/.gemini/antigravity-cli/log/`）里能看到 `Using file-based token storage`。SSH 会话里的 Linux 开发机是这种情况；macOS + agy 1.5.15 实测也使用同一文件 token（Keychain 无新增条目）。若你的桌面版 agy 确实把凭证只存进系统钥匙串、没有这个文件，本工具仍读不到——以该文件是否存在为准。
- Node.js ≥ 22.21（用到 `--use-env-proxy`），不依赖第三方包。
- 常驻服务：Linux 用 systemd --user 单元 `agy-rotate.service`，macOS 用 launchd LaunchAgent `com.agy-rotate.daemon`（均由 `agy-rotate install` 自动安装）。其他平台可在终端前台运行 `agy-rotate serve`。
- **macOS 注意（agy 1.5.15 实测）**：全新影子数据目录首次走 ACP `session/new` 前，必须先在同一连接成功调用一次 `authenticate(oauth-personal)`，否则回 `-32000 Authentication required`（与钥匙串无关）。`acp-proxy` 已内置 `ensureGenAuth()` 自动补这个握手，无需手动处理；自研 ACP 客户端/脚本需自行先 authenticate。另外 `--app-data-dir` 只接受相对 `--gemini-dir` 的相对路径。
- 自动继续 Paseo 会话需要本机装有 Paseo（`paseo` CLI 可用），可选。
- agy 需要海外出口（支持在环境变量、负载均衡池或单账号维度分别配置 HTTP / HTTPS / SOCKS5 / SOCKS5H 代理）；开发机直接出境不稳时也可见 [overseas-proxy/](overseas-proxy/README.md)。

## 原理（实测依据，2026-11-22，agy 1.5.14）

- 在 SSH 会话里，`agy` 把凭证存在文件里（日志：`Using file-based token storage because SSH session detected`），文件是 `{"token":{access_token,token_type,refresh_token,expiry,expires_in},"auth_method":"consumer","id_token_email":...}`。
- 这份 refresh_token 用 agy 内置的公开桌面 OAuth client（与 Antigravity IDE 是同一个，AsterGate 也用它）能刷新，刷新时 Google 不发新的 refresh_token。所以每个账号只要登录一次，凭证可以一直用。
- 仓库里不放 client secret。首次使用时，从本机 agy 二进制里找出所有 `GOCSPX-` 候选，用一个无效的 refresh_token 逐个试探：secret 正确时 Google 返回 `invalid_grant`，错误时返回 `invalid_client`。确认后缓存在 `~/.config/agy-rotate/client.json`（权限 0600）。也可以用 `AGY_ROTATE_CLIENT_SECRET` 环境变量直接指定。
- 每个 `agy` 进程**只在启动时读一次**凭证文件（`keyringAuth: loaded token`），之后在内存里每小时刷新一次，再写回这个文件。由此得出两点：
  - 对终端里直接运行的 agy，切换只影响**之后新启动**的进程（`agy -c` 可以接着原对话）。Paseo 会话改用下文的“按会话绑定账号”，额度用尽时会自动换号并继续。
  - 老进程刷新时会把它自己账号的 token 写回文件，把切换冲掉。守护进程会发现这种情况：先把这份 token 收进对应账号（它是最新的），再把文件恢复成当前账号。
- 由本工具写入的凭证文件，agy 能直接读取和使用：实测它读到了写入的 expiry，没有再刷新。
- 额度查询照 AsterGate 的 Antigravity 适配器实现：`retrieveUserQuotaSummary` 从 daily 主机读，因为 agy 的推理也发往 daily，两边是同一本账。额度分 Gemini、Claude/GPT、Argon 三组，每组有 5 小时和每周两个窗口。

## 安装与上手

两种安装方式任选其一（零第三方依赖，都支持自动更新）。

**方式一：从 bnpm 全局安装**（推荐，之后从 bnpm 自动更新）：

```sh
npm install -g @byted/agy-rotate --registry https://bnpm.byted.org
agy-rotate install                  # 安装常驻服务（Linux=systemd --user；macOS=launchd），其余步骤同下
```

**方式二：Git 克隆**（按 Git 仓库自动更新）：

```sh
git clone git@code.byted.org:toutiao/agy-rotate.git ~/agy-rotate
node ~/agy-rotate/cli.js install    # 安装常驻服务（Linux: agy-rotate.service systemd --user；
                                    # macOS: com.agy-rotate.daemon launchd）+ ~/.local/bin/agy-rotate；
                                    # 同时把当前 shell 的代理变量写进 ~/.config/agy-rotate/env（0600）
                                    # agy 若经包装脚本走单独的代理：加 --proxy-env <KEY=VALUE 文件>
agy-rotate add                      # 把 agy 当前登录的账号收进账号池
agy-rotate web                      # 打印管理页面地址（带令牌），在页面上点「＋ 添加账号」逐个登录其他账号
agy-rotate list --refresh           # 逐个查一遍额度
agy-rotate paseo install            # （可选）让 Paseo 会话按会话绑定账号，额度用尽自动换号继续
```

### 自动更新与版本管理

两种安装方式都支持自动更新：

- **Git 克隆**（上面的方式）：按 Git 仓库更新，见下文。
- **npm 全局安装**（`npm install -g agy-rotate`，或从公司内部 npm 镜像安装）：去当初安装的那个 registry 查最新版本，有新版本时执行 `npm install -g agy-rotate@<新版本>` 并重启守护进程。registry 依次取：环境变量 `AGY_ROTATE_UPDATE_REGISTRY` > 包里 `publishConfig.registry` > 安装记录（`node_modules/.package-lock.json` 里的 tarball 地址）> `npm config get registry`。非全局安装不会自动升级，页面会给出要手动执行的命令。

**从 Git 克隆改成 npm 安装**（数据不受影响：账号、配置、状态都在 `~/.config/agy-rotate`、`~/.local/state/agy-rotate`、`~/.gemini/agy-rotate`，与安装目录无关）：

```sh
npm install -g @byted/agy-rotate --registry https://bnpm.byted.org   # PATH 里的 node 需 ≥ 22.21
agy-rotate install               # 守护进程改从 npm 安装目录启动；保留原 env；Paseo 启动器链接跟着切过去
agy-rotate version               # 应显示 mode=npm
```

已在运行的会话继续用旧目录的代码，下次新建或重启后才切到新版本，所以旧的克隆目录等这些会话都结束后再删。

不想自动升级时关掉 `autoUpdate`，页面左上角版本号和顶部通知仍会提示新版本，点「立即更新」手动升级。

守护进程默认开启自动更新（`autoUpdate: true`，每小时 ±10% 抖动检查一次，启动 45 秒后首次检查）：

- **安全 Git 更新**：仅当处于默认分支（`main` / `master`）、工作区干净且可 fast-forward 时执行 `git pull --ff-only`，绝不覆盖本地未提交改动或开发分支；
- **安全重启**：升级后先做 `node --check` 语法自检，仅平滑重启 `agy-rotate.service` 守护进程，**不会重启 Paseo，也不会中止正在运行的 `agy` 会话或 `/swarm` 蜂群**；
- 手动操作与配置：
  ```sh
  agy-rotate version                          # 查看当前版本、中间层版本与安装方式
  agy-rotate update --check                   # 仅检查远端仓库是否有新提交
  agy-rotate update                           # 立即拉取更新并平滑重启守护进程
  agy-rotate config set autoUpdate=false      # 关闭后台自动更新（仍可随时手动 update 或在网页点「立即更新」）
  ```
  管理页面「设置 → 软件更新」也可一键检查与更新。

### 添加账号（网页，同 AsterGate）

页面点「＋ 添加账号」：

1. 生成 Google 登录链接（可以填写邮箱，让 Google 预选该账号），然后在浏览器里打开。
2. 登录并同意授权。浏览器随后会跳到 `http://127.0.0.1:51121/oauth-callback?...`，这个页面**打不开是正常的**：这是官方 IDE 为这个 OAuth client 登记的回调地址，此时没有任何进程在监听它。把地址栏里的完整地址粘回页面，点「完成添加」。

后台的做法：OAuth 授权码流程加 PKCE。PKCE verifier 只保存在守护进程内存里，10 分钟过期，每个链接只能用一次。用拿到的授权码换出 refresh_token，再组装成和 agy 写的一模一样的凭证文件存进账号池。OAuth client 和授权范围都与 agy 自己登录相同（`openid aicode cloud-platform userinfo.email userinfo.profile cclog experimentsandconfigs`，2026-11-22 从 agy 的 token 读到的）。添加别的账号**不会碰 agy 当前的凭证文件**。只有一种情况例外：重新登录的正好是当前账号（比如凭证失效后修复），这时会直接把新凭证写给 agy。勾选「添加后立即设为当前账号」则添加后马上切换。

终端里的同样流程：`agy-rotate login [--hint 邮箱] [--keep]`，打印链接，再把跳转后的地址粘回来。备用方式是 `login --via-agy`：先把当前凭证移开，启动 agy，走它自己的登录。

**换号不要用 agy 的 `/logout`**：无法确认它会不会在 Google 那边吊销授权，一旦吊销，存下的凭证就失效了。

macOS 上，普通 agy 的钥匙串令牌刷新有时会清理 rotate 使用的文件凭证。可选择启用 `agy-rotate config set keyringRefreshRecovery=true`：守护进程只在刚观察到文件存在、文件随后消失且同一短时间窗口内有仍在运行的普通 agy 刷新令牌时恢复当前账号；没有证据、日志不可读、正在登录或发现近期 `/logout` 时仍暂停。该选项默认关闭，不改变普通 agy 的登录方式。极短时间内其他进程恰好刷新且登出未被日志或历史记录捕获时，无法完全区分两者；需要主动登出时可先执行 `agy-rotate auto off`。

### 打开页面

默认只监听 `127.0.0.1:18120`。在自己电脑上访问有两种办法：

- 端口转发：`ssh -L 18120:127.0.0.1:18120 <这台机器>`，然后打开 `agy-rotate web` 打印的地址。
- 让它同时监听开发机的内网地址：`agy-rotate config set listen=<内网 IP>`，再执行 `agy-rotate restart`。之后 `agy-rotate web` 会打印 `http://<主机名>:18120/#token=…`。这里只绑定你指定的地址，`0.0.0.0` 会被拒绝。代价是内网里任何人都能打开这个页面（没有令牌看不到数据，也操作不了），而且走的是明文 HTTP。

令牌放在 `#` 后面，不会出现在服务器日志里；页面会把它存进 localStorage，下次直接打开不带令牌的地址就行。

页面采用左侧导航控制台（支持浅色 / 深色 / 跟随系统与 `⌘K` / `Ctrl+K` 快捷命令面板）：概览、账号、ACP 会话、请求记录、用量分析、事件日志、设置（地址形如 `#/requests`，可以直接收藏）。

### 请求记录与用量分析

经 `agy-rotate acp` 的会话（Paseo、编辑器等 ACP 客户端），中间层每次把 `session/prompt` 转给 agy 都记一条到 `requests.jsonl`：时间、耗时、会话、账号、模型、结果（成功 / 失败 / 取消，失败时带错误码，如 `RESOURCE_EXHAUSTED`）和 agy 返回的 token 用量（未缓存输入、缓存读、输出、思考）。**不记录提示词和回复内容**，只记提示词的字符数。一轮因额度失败、换号后自动「继续」时记两条，两条共用 `turnId`，页面上第二条标「↳ 换号继续」。

- 请求记录：按时间范围、结果、失败原因（额度用尽 / 网络错误 / 服务不可用 / 地区限制 / 认证 / 其他，按 agy 的报错文案归类）、账号、模型、会话筛选，按天分组、最新在前。表格上方是当前筛选结果的汇总（请求数、成功率、token 构成、缓存命中率、耗时）；每行的 token 用一根构成条（缓存读 / 未缓存输入 / 输出）表示；点击任意行打开右侧详情抽屉（支持 `↑` / `↓` 切换上下条与 `Esc` 关闭），展示开始与结束时间、调用次数、轮次与第几次尝试、可一键复制的各类 ID、Token 四项拆分明细及完整报错。
- 用量分析（1 小时 / 24 小时 / 7 天 / 30 天）：
  - 轮次成功率：一轮以最后一次请求为准，换号继续后成功的算成功。
  - 请求成功率：每次请求单独计。两种成功率都不计取消的。
  - Token 总量。
  - 缓存命中率 = 缓存读 ÷（未缓存输入 + 缓存读），按 token 计。
  - 成功请求的耗时（min / p50 / p90 / max / mean 和样本数）。
  - 按时间的请求数、token 构成、缓存命中率走势。
  - 按账号、模型、会话的明细，以及失败原因。

### 按账号看：额度预测

账号卡片上点邮箱进入账号详情（`#/account/<邮箱>`）：每个额度组的 5 小时和每周窗口各一张卡片，显示剩余比例、**整个窗口约多少 token**（附 80% 区间和置信度）、剩余约多少 token、本窗口经中间层用了多少、按最近速度会不会在重置前用尽；下面是额度剩余走势（5 小时与每周两条线）和这个账号的 token 用量、按模型 / 会话的明细。账号页顶部是**账号池合计**：可用账号的剩余 / 整个窗口 token 之和。

估算参照 AsterGate 的 increments estimator（`capacity.js`）：
- Google 只给每个窗口的剩余比例。守护进程每次查额度都记一条读数到 `quota-history.jsonl`；两次读数之间剩余比例下降了多少、这段时间经中间层用了多少，两者之比就是整个窗口的容量。窗口起点（重置时间 − 窗口长度）在请求记录范围内时，从 100% 到第一次读数也算一段。
- Token 去重与折算：实测 `agy` 的 `outputTokens` 已包含 `thoughtTokens`（`input + cachedRead + output === total`），所有统计与容量折算均已去重对齐。拟合前按 Gemini 3 Pro 公开价比例折算（缓存读 0.1、输出含思考 6 倍未缓存输入），最后按账号近 24 小时的用量结构换回总 token。
- 稳健回归与异常剔除：采用 Tukey bisquare 多起点非对称稳健回归。若某段时间有未经过中间层的消耗（终端 agy、后台子代理等），异常偏大的跌幅会被自动降权剔除并计入「外部占比」，不会拉低容量估算。
- 跨窗口比例推算：同一账号的 5 小时与每周窗口在连续读数中比例稳定时（如 Ultra 4.0×、Pro 3.5×），当其中一个窗口自身降幅不足 3% 时，自动由已拟合的另一窗口按稳定比例推算；等本窗口自身降幅达 3% 后自动切为独立拟合。
- 越近的数据权重越大（72 小时减半）；读到 0% 的时段不算；自己估不出的账号按同套餐账号的中位数估算（标「同套餐」）。
- 「用尽时刻」按最近 1 小时（每周窗口 24 小时）的下降速度外推，包含所有来源的消耗。
- 当前账号和有会话在用的账号每 10 分钟（`checkIntervalSec`）查一次额度；正在服务的账号（最近 5 分钟有推理）每分钟左右查一次（`busyCheckIntervalSec`）。正常使用几个小时后开始出结果。

终端里直接运行的 agy 不经过中间层，没有记录。中间层进程不会加载升级后的新代码，启动时会把版本号记进会话绑定。**旧版会话空闲后自动升级（`proxyAutoUpgrade: true`）**：`paseo agent reload` 会发 `session/close` 触发 agy 的 `ForceStopCascadeTree`，会中止仍在后台运行的子代理，所以守护进程每分钟最多升级 2 个，而且只挑：没有进行中的一轮、Paseo 不是运行中、10 分钟内没有活动、不在等额度、agy 没有子进程且 15 分钟内日志里没有模型 / 工具 / 子代理调用的会话；Paseo 重新拉起后原会话自动加载。请求记录页会按「为什么还没升」分类计数，也可以在会话表手动点「升级」（同样会检测后台活动）。设置里可以关掉自动升级。编辑器等客户端的会话要在客户端里重启。文件超过 20MB 时只保留最近 5 万条。

需要 Node.js ≥ 22.21（用到 `--use-env-proxy`），不依赖第三方包。

## ACP 会话：按会话绑定账号、额度用尽同一轮内换号继续

任何 ACP 客户端（Paseo、编辑器的 ACP 插件、自己的脚本）都可以把启动命令从 `agy acp` 换成 `agy-rotate acp`。这样客户端和 agy 之间就多了一层中间层：

```
ACP 客户端 ──stdio──▶ agy-rotate acp（中间层）──stdio──▶ agy acp --app-data-dir agy-rotate/<账号>
```

- **按会话分配账号**：会话标识取 `AGY_ROTATE_SESSION`（写一个固定名字，重启后仍用同一个账号），没有就取 Paseo 的 `PASEO_AGENT_ID`，再没有就按进程分配。分配规则见下面的“分配模式”。
- **平时原样转发**：agy 发给客户端的请求（权限确认等）会重新编号，客户端回应时换回原编号，这样换号前后编号不会冲突。
- **一轮因额度结束时**，有三种表现：返回 JSON-RPC 错误；agy 发一条 `⚠ RESOURCE_EXHAUSTED (code 429): …` 消息后正常结束本轮（agy 遇到 API 错误时就是这样做的，2026-11-22 用一次地区限制错误实测了这个格式）；agy 自己的日志里出现额度报错。出现任一种，中间层先**现查绑定的账号是否真的用尽**，没用尽就原样交给客户端。确认用尽后：换到有额度的账号重启 agy，`initialize` 后用 `session/load` 加载原会话（agy 重放的历史被吞掉，不会重复显示），恢复之前设置的模型和模式，再发一条“继续”（`resumePrompt`），最后把这一轮的结果作为原请求的回应交给客户端。对客户端来说，只是这一轮变长了。
- **下一轮开始前**，如果绑定的账号已经确认用尽，而且没有正在进行的轮次，就先换号再转发，不发“继续”。
- 没有可用账号时，把报错交给客户端，会话记为“等待额度”。护栏和守护进程一样：两次自动继续至少间隔 `resumeMinGapSec`，24 小时内最多 `maxResumesPerDay` 次，`autoResume` 可以关掉。

接入编辑器（以 Zed 的 `agent_servers` 为例，其他客户端的写法见各自文档，填的是同样的命令、参数和环境变量）：

```json
{
  "agent_servers": {
    "Antigravity (agy-rotate)": {
      "command": "/home/<你>/.local/bin/agy-rotate",
      "args": ["acp"],
      "env": { "AGY_ROTATE_SESSION": "zed" }
    }
  }
}
```

注意：客户端启动 `agy-rotate acp` 时的代理环境，要和平时运行 agy 时一致（`HTTPS_PROXY` 等）。代理不对的话，Google 会按出口 IP 判断地区，返回 `User location is not supported`，而且这跟中间层无关。

### Paseo

```sh
agy-rotate paseo install     # 让 Paseo 的 antigravity 提供方经 agy-acp 启动器起 agy（先备份 ~/.paseo/config.json，再 paseo daemon reload）
agy-rotate agents            # 会话 ↔ 账号绑定
agy-rotate resume <会话>     # 手动换号继续（经 Paseo reload + 发继续）
agy-rotate paseo uninstall   # 恢复原配置
```

- `paseo install` 有三种接法：
  - 提供方直接起 agy：替换 `command[0]`。
  - 提供方经包装脚本起（比如脚本里先设代理），脚本用某个环境变量找 agy：替换这个变量。值指向 agy 二进制的变量会被自动识别；识别不出时用 `--bin-env=<变量名>` 指定。
  - 配置里还没有这个提供方：新建一个。
  
  提供方名默认 `antigravity`，不一样时用 `--provider=<名称>`。真正的 agy 路径写进提供方环境的 `AGY_ROTATE_AGY_BIN`，启动器据此找到 agy。
- 启动器只接管带 `PASEO_AGENT_ID` 的进程，把它交给 `agy-rotate acp` 中间层。Paseo 探测提供方是否可用这类短命进程，用默认凭证。
- 设置 `AGY_ROTATE_PROXY=0` 可以不经中间层：只分配账号，然后 `exec agy`。额度用尽后由守护进程处理：从 Paseo `daemon.log` 的 `turn_failed` 或 agy 日志发现，确认用尽后改绑账号，执行 `paseo agent reload`，再 `paseo send` 一条“继续”。
- 经中间层的会话由中间层自己在同一轮里处理。守护进程只接手中间层放弃、记为“等待额度”的 Paseo 会话：巡检时发现有账号恢复，就 reload 并发“继续”。

### 共享会话与设备隔离的实测依据（2026-11-22 / 2026-11-25，agy 1.5.14–1.5.16）

- `agy acp` 有隐藏参数 `--app-data-dir`，凭证就从这个目录读取。注意它是相对 `~/.gemini` 解析的，传绝对路径也会被拼到 `~/.gemini` 下面。
- 每个账号建一个影子目录 `~/.gemini/agy-rotate/<账号>/`：凭证、`log/`、**独立持久化的 `installation_id`（每账号独立 UUIDv4，老版本软链会自动迁移）**、`presence/`、`crashes/` 与 `last_check.timestamp` 归各账号独立隔离；`conversations/`、`brain/`、`conversation_summaries.db*`、`jetbox_summaries_proto.pb` 等软链接到 `~/.gemini/antigravity-cli`。实测：在影子目录里跑完一轮对话，换号后仍能 `session/load` 加载并接着原会话继续。
- agy 写根目录文件时用的是“临时文件再 rename”，会把软链接换成普通文件。实测一轮对话里只有 `jetbox_summaries_proto.pb`（会话摘要索引）会这样，守护进程每 5 秒把它同步回主目录，再恢复软链接。

分配模式（`assignMode`）：
- `fill`（默认）：新会话都用当前账号；在终端 `agy-rotate use` 或网页点「设为当前」切换当前账号时，既有未固定会话也会自动改绑到新的当前账号（运行中的任务不会被打断，在下一轮开始前由中间层无感切号）；当前账号用尽后全局轮换，被打断的会话也换到新的当前账号。除了换号的过渡期，同一时刻只有一个账号在用。
- `spread`（受控负载均衡，参考 AsterGate 调度与冷却设计）：
  - **强会话粘性（默认开启，`stickySessions: true`、`stickyFailover: true`、`stickyTtlHours: 168`）**：参考 AsterGate `StickyQuota` / `AffinitySticky`，实现「Agent 绑定 + ACP 对话 `sessionId` 跨进程粘性」双层固定——同一会话多轮对话、进程重启、甚至新进程 `session/load` / `session/resume` 续聊都自动回到原账号，最大化保留提示词缓存；调整白名单、权重、并发上限或别号额度波动绝不中途踢走健康老会话；
    - **默认允许异常自动切号（`stickyFailover: true`）**：绑定的账号额度用尽、自动冷却、停用、待验证或失效时，立即自动切到均衡池内其他健康账号并同步更新粘性归属（旧账号恢复后不回弹）；
    - **可选更强粘性锁（`stickyFailover: false`）**：禁止一切自动切号，即使原账号不可用也保留原绑定，仅允许手动改绑/手动换号继续或在原账号恢复后继续。
  - **指定账号池白名单（`spreadAccounts`）**：显式圈定新会话与故障转移的目标账号（**建议把个人主力号排除在白名单外**），同时活跃账号数受 `spreadMaxAccounts` 限制（默认 2 个）。
  - **节奏感知打分**：结合在用会话数、单账号 `weight` / `maxSessions`、5h 窗口消耗速率刹车（防单号短时暴冲触发风控）与每周余量权重分配新会话。
  - **独立安全水位线**：5 小时与每周阈值分开配置，默认 **5h ≤ 2%**（`fiveHourThreshold: 0.02`）、**每周 ≤ 1%**（`weeklyThreshold: 0.01`），避免账号被抽干至 0%。
  - **按消耗速度提前停用（参考 AsterGate 的忙碌账号读数与保护线）**：正在服务的账号每分钟左右读一次额度（`busyCheckIntervalSec`，默认 60 秒，±20% 抖动），相邻读数算出每分钟掉多少；余量按「读数 − 速度 ×（距读数时间 + 到下次读数的时间）」估，估值到水位线就提前停用，不等真的读到线。几十个会话压在一个号上时 5h 额度每分钟能掉 5%～15%，只看读数会直接用到 0。
  - **一轮进行中换号**：一轮对话可能连续跑十几分钟。运行中的账号到线或不可用时，本地认证代理从下一个模型请求起改用新账号的凭证（agy 不重启、对话不中断），绑定同步改到新账号，下一轮开始前再按原流程切换 agy。
  - **新号爬坡保护**：新加入的账号在 `rampHours`（默认 `24` 小时，0 关闭）内最多承接 `rampMaxSessions`（默认 `4` 个，0 不限）并发会话。
  - **单账号 / 账号池独立代理**：支持按账号配置 `proxyUrl` 或为均衡池配置 `spreadProxyUrl`（优先级 `账号 > 均衡池 > 全局环境变量`，支持 `http://`、`https://`、`socks5://`、`socks5h://`、`direct`），确保推理（经 `ccpa-proxy`）与 OAuth / 查额度共用同一出口且账号间连接池完全隔离；账密在网页、API 与事件日志中自动脱敏。
  - **5 级自动冷却与防雪崩**：
    - L1 Google ToS 封禁（403）→ 标 `suspended` 并自动停用（`tosAutoDisable: true`）+ 自动救回绑定会话；
    - L2 `invalid_grant` → 标凭证失效并自动救回会话；
    - L3 403 `VALIDATION_REQUIRED` → 账号级阶梯隔离（`30m → 2h → 6h → 24h`）；
    - L4 429 / 额度用尽 → 模型组级冷却（优先遵循 Google `Retry-After` / `RetryInfo` / `quota will reset after X` + 2 分钟宽限，否则按 `30s → 1m → 2m → 4m → 8m → 15m` + 确定性账号抖动退避）；
    - L5 503 / 529 / 504 / 网络抖动 → 2 分钟滑动爆发门限（防单次抖动误冷）+ 防全池雪崩（绝不锁死最后一个健康账号）；
    - 随时可在网页或终端 `agy-rotate cooldown clear <账号>` 手动解除冷却。

## 命令

| 命令 | 说明 |
|---|---|
| `status`（默认） | 账号一览：当前账号（▶）、各组 5h/周剩余比例、可用状态、多久后恢复。只读本地缓存，不发请求 |
| `list --refresh` / `refresh [账号]` | 现查额度。查全部时串行、每两个账号之间随机隔 1–3s |
| `add` / `import <文件>` / `login [--hint 邮箱] [--keep]` | 收入当前登录 / 从凭证文件导入 / OAuth 登录添加新账号或修复失效账号（`--keep` 添加后改用新账号） |
| `use <账号>` | 手动切换当前账号（可写邮箱、前缀或序号）；`fill` 模式下同步把既有未固定会话改绑到该账号 |
| `use carbon` / `use neon` | 刷新模型目录，选择支持对应模型且有额度的账号；后续终端轮换只在该模型池内进行，并默认使用对应的 `high` 模型 |
| `use all` | 取消模型池限制，保持当前账号 |
| `check` | 立刻巡检一次，需要的话就切换 |
| `exec [-- agy 参数]` | 启动 agy 前先确认当前账号有额度，没有就先换号。5 分钟内查过且可用就不再查 |
| `enable` / `disable` / `remove` / `note` | 账号管理 |
| `pool [ls\|add\|rm\|set\|clear\|proxy]` | 管理负载均衡参与账号白名单与均衡池默认代理 |
| `proxy <账号> <url\|direct\|clear>` | 为单个账号配置独立出口代理（支持 HTTP / HTTPS / SOCKS5 / SOCKS5H / direct） |
| `cooldown [ls\|clear <账号>]` | 查看或手动解除账号自动冷却状态 |
| `auto on\|off`、`config set k=v` | 轮换开关与参数（含 `fiveHourThreshold` / `weeklyThreshold` / `rampHours` / `rampMaxSessions` / `cooldownEnabled` / `tosAutoDisable`） |
| `events` | 切换、写回恢复、凭证失效、软件更新等事件 |
| `install` / `uninstall` / `restart` / `serve` | 守护进程 |
| `version` / `update [--check]` | 查看版本与安装方式、检查或立即从 Git 仓库拉取更新 |

模型池只接纳目录中明确支持相应 `high` 模型的账号；目录刷新失败、额度用尽或所有账号不可用时，不会回退到池外账号。已有终端 agy 进程需要重启才能使用新账号；切换模型池不会批量改绑已有 ACP 会话，会话仍按自己的模型和原有失效规则处理。`exec` 显式指定 `--model` 时沿用指定模型，但不会自动切换模型池；请先选择对应模型池或用 `use all` 解除限制。

网页（`agy-rotate web` 打印地址）左侧导航与顶栏控制台（支持浅色 / 深色 / 跟随系统、移动端抽屉导航及 `⌘K` / `Ctrl+K` 快捷搜索）：
- **概览**：当前账号、可用账号数、池预估剩余与在线 ACP 会话（含后台活跃计数）；启用账号快览表（内联 5h / 每周进度条与一键设为当前）；近 24 小时用量与 Token 构成条；账号使用方式（集中使用 / 负载均衡）、自动轮换与自动继续开关、最近事件。
- **账号**：账号池合计（估算）；支持**卡片 / 表格双视图**与排序（默认 / 剩余额度优先 / 在线会话优先）；每个账号展示 5 小时与每周额度、预估 token（点击进入账号详情）及关联 ACP 会话；可以设为当前、一键把其他会话迁入当前账号、查额度、复制邮箱、编辑备注、重新登录、停用、删除（所有确认与输入均采用内建弹窗）。「＋ 添加账号」弹窗：生成链接 → 粘贴回调地址，粘贴时立即识别授权码并核对 state。
- **ACP 会话**：支持按状态（运行中 / 后台运行中 / 等额度 / 空闲）、按账号筛选及关键词搜索；实时展示进行中会话耗时、待下轮切号状态与估算 token；支持一键把其他会话切到当前、下拉改绑账号（下一轮开始前生效）、手动升级旧版中间层（带后台子代理保护检测）、手动换号继续、清除已退出会话与跳转请求记录。
- **请求记录**、**用量分析**：见上文。
- **事件日志**：支持关键词搜索及按切换、会话、账号、异常、设置筛选。
- **设置**：分组展示，用尽阈值附实时百分比预览，改动后底部出现悬浮保存栏（支持 `⌘S` / `Ctrl+S` 保存）。

### 临时错误自动继续

agy 遇到 token 过期（`UNAUTHENTICATED (code 401)`）、网络错误（`There was a network issue…`）、503 时不会自己重试，而是发一条「⚠ …」把这一轮直接结束，几十分钟的任务就停在那里。2026-11-23 实测的 401：agy 的 access token 01:44:55 过期，01:45:07 的模型请求用了旧 token 被拒，agy 01:45:16 才刷新，这一轮已经结束。长任务每跑满一小时都可能碰上这个时间窗。

中间层对这类错误：额度没用尽就不换号，等 `retryDelaySec`（默认 20 秒，agy 这时已经刷新了 token）后在同一轮里发 `retryPrompt`，每轮最多 `maxRetriesPerTurn` 次（默认 2）；受「自动继续」开关控制。请求记录里这一次标「↳ 自动重试」，事件里记「自动重试」。

## 轮换规则

- **判定组**（`groups`，默认 `gemini`）：勾选的组都有额度，账号才算可用。agy 默认模型是 Gemini 4 Neon，属于 Gemini 组；主要用 Claude 的话，改成 `groups=partner` 或 `gemini,partner`。
- **用尽**：某个窗口剩余比例 ≤ 对应窗口阈值（默认 5 小时 `fiveHourThreshold = 2%`，每周 `weeklyThreshold = 1%`），而且还没到重置时间；正在服务的账号按消耗速度外推，预计下次读数前会到线的也算用尽（最多外推 10 分钟）。如果快照显示用尽、但重置时间已经过了，就当作未知，用之前会重新查。
- **选下一个账号**：额度快照新鲜（`candidateFreshSec`，默认 30 分钟内）且可用的账号优先，其中剩余多的优先；其次是快照过期的账号，切换前现查确认，每轮最多现查 3 个。凭证失效、已停用、额度用尽的账号不参与。
- **粘住当前账号**：只在当前账号用尽时才换，不做轮询式的负载均衡。
- **护栏**：两次自动切换至少间隔 `minSwitchIntervalSec`（默认 5 分钟）；24 小时内最多自动切换 `maxSwitchesPerDay` 次（默认 8 次），到上限就停在当前账号并记一条事件。另外，login 进行中、凭证文件不存在时都会暂停自动轮换。
- 查不到额度（网络错误、5xx）**不算用尽**，不会因此切换，下一轮再查。refresh_token 失效（`invalid_grant`）时标记为“凭证失效”，在页面上用该账号再走一次「添加账号」就能修复。

## 封号风险：降低了什么、没法降低什么

**这个工具做到的：**

- 推理请求全部由官方 `agy` 二进制发出，请求内容和客户端身份都不改，也不经过网关或代理改写。这跟 AsterGate 的网关模式不同：网关模式是由网关伪装成 Hub 客户端去重放请求。
- 默认（`fill`）只在用尽时才换号，不在多个账号间均摊流量；每天的切换次数和每个会话的自动继续次数都有上限。
- 额外的请求只有只读接口：token 刷新、`loadCodeAssist`（每个账号每天最多一次）、额度汇总。当前账号默认每 10 分钟查一次，带抖动；其他账号只在需要换号或手动刷新时才查，不在后台轮询。
- 查额度和 agy 走同一个出网代理：支持账号级 `proxyUrl` > 均衡池 `spreadProxyUrl` > 全局环境变量（`install` 时抓取当前 shell 的代理变量，或用 `--proxy-env` 指定），推理与查额度共用同一出口且账号间连接池独立，避免同一账号同时从两个出口 IP 出现。
- 客户端身份对齐：影子目录为每个账号持久化独立 `installation_id`（UUIDv4）并隔离 `presence/`、`crashes/`；`ccpa-proxy` 透明学习本机真实 `agy` CLI 的 `User-Agent` 供查额度复用，去掉非官方的 `X-Goog-Api-Client` 与 `Client-Metadata` 头，`loadCodeAssist` 与推理统一走 `daily-cloudcode-pa.googleapis.com`。

**关于 spread（多个账号同时用）：**

- 能做到：显式白名单圈定均衡池（可将个人主力号隔离在池外）；每个会话强黏性不乱跳；每账号独立 `installation_id` 与可选独立代理出口；新号 24h / ≤4 会话爬坡保护 + 5h 速率刹车 + 5 级自动冷却故障隔离。
- 风险判断：相比 `fill` 单号串行，多号同时并发仍会带来更高的风控敏感度（尤其共用同一出口 IP 时）。通过白名单、每号独立代理、独立 `installation_id`、新号爬坡和 5h 刹车可将风险显著收敛，但**无法降到零**。
- 总消耗不变：分摊既不会让额度更耐用，也不会更快用完。它只让单个账号的 5 小时窗口更晚触顶，减少的是“停下来、换号、再继续”的次数。
- 公开信息只有这些：Google AI 开发者论坛上有一条以官方口吻写的回复（[2026-07-15](https://discuss.ai.google.dev/t/is-switching-google-antigravity-accounts-a-tos-violation/174378)），说在自己名下的多个付费账号之间切换来管理用量不算违反服务条款；容易出问题的是来自打折或共享池的账号；回复没提同时使用。另外有一个帖子（[2026-11-15](https://discuss.ai.google.dev/t/false-positive-tos-ban-when-switching-accounts-in-official-antigravity-app-appeal-form-gives-zero-room-to-explain/200651)）里，一位 Ultra 付费用户说自己在官方客户端里手动切到第二个账号时被封，同帖还有其他人报告被封，申诉表单没有说明栏，帖子里没有官方回复。这些都不是条款原文。
- 建议：默认用 `fill`；开 `spread` 时务必通过 `spreadAccounts` 把个人主力号排除在外，控制同时活跃池在 2–3 个号，有条件时为不同账号配置稳定独立代理。

**这个工具没法消除的风险：**

- 用多个账号绕过单账号的额度上限，本身就可能违反 Google 的服务条款；即使隔离了 `installation_id` 与代理，同机行为模式与账号来源仍可能被关联。风险只能尽量收敛、没法降到零，切勿将个人主力号放入高并发均衡池。

## 安全与隐私

这个工具保管的是能长期使用的 Google 凭证，请按同等级别对待：

- **账号凭证**：每个账号的 refresh_token 存在 `~/.config/agy-rotate/accounts/`（文件 0600、目录 0700），授权范围和 agy 自己登录一样，含 `cloud-platform`。不要把这个目录拷到别处、提交进仓库或发给别人。不再使用某个账号时，先在页面上删除，再到该 Google 账号的「第三方应用访问权限」里移除 Antigravity，这样 Google 那边的授权也会吊销。
- **OAuth client**：用的是 agy 内置的公开桌面 client。仓库里不放 client secret，secret 从本机 agy 二进制里读出后缓存在 `~/.config/agy-rotate/client.json`（0600）。
- **管理页面**：
  - 默认只监听 `127.0.0.1`，所有 `/api` 都要带令牌。令牌在 `~/.local/state/agy-rotate/control.token`（0600），同机其他用户读不到；拿到令牌的人能看账号列表、切号、加删账号，但任何接口都**不返回**凭证。
  - 用 `listen` 额外监听内网地址时，页面走**明文 HTTP**：令牌和添加账号时粘贴的回调地址（含一次性授权码）会以明文经过网络。授权码离开守护进程内存里的 PKCE verifier 就换不出凭证，风险有限，但令牌一旦被截获，别人就能操作你的账号池。共享网络上尽量用 `ssh -L` 端口转发，不要开 `listen`；怀疑令牌泄露时删掉 `control.token` 再 `agy-rotate restart`，会生成新令牌。
  - 浏览器把令牌存在该地址的 localStorage 里，公用电脑上用完请清掉。
- **服务环境文件** `~/.config/agy-rotate/env`（0600）：install 时写入代理变量；当前环境有 `PASEO_PASSWORD` 时也会**复制一份**进去，供守护进程调 Paseo CLI。不想留副本可以删掉这一行，只是守护进程就没法自动继续不经中间层的 Paseo 会话。
- **本地记录**：`events.jsonl`、`requests.jsonl` 和 `quota-history.jsonl` 里有账号邮箱、会话标识和模型名，请求记录**不含**提示词和回复内容；`state.json` 里有会话的工作目录。这些文件都只在本机。
- **对外请求**：除了 agy 自己的推理请求，本工具只向 Google 发 token 刷新、`loadCodeAssist` 和额度查询这几个只读请求，不连接任何第三方服务，也不上报数据。

## 环境变量

| 变量 | 作用 |
|---|---|
| `AGY_ROTATE_AGY_BIN` | agy 二进制路径（默认 `~/.local/bin/agy`，找不到就找 PATH 里的 agy） |
| `AGY_ROTATE_CLIENT_SECRET` | 直接指定 OAuth client secret，不从 agy 二进制里找 |
| `AGY_ROTATE_SESSION` | `agy-rotate acp` 的会话标识：同名会话重启后仍用同一个账号 |
| `AGY_ROTATE_PROXY=0` | Paseo 启动器不经中间层，只分配账号后直接运行 agy |
| `AGY_ROTATE_PORT` | 管理页面端口（默认 18120，也可以 `config set port=`） |
| `AGY_ROTATE_HUB_VERSION` / `AGY_ROTATE_USER_AGENT` | 只读请求的 User-Agent 版本号 / 整串 |
| `AGY_ROTATE_PASEO_BIN` / `AGY_ROTATE_PASEO_LOG` | Paseo CLI 路径 / Paseo 守护进程日志（默认 `~/.paseo/daemon.log`） |
| `AGY_ROTATE_AGY_DIR` / `AGY_ROTATE_CONFIG_DIR` / `AGY_ROTATE_STATE_DIR` | agy 数据目录 / 账号池与设置 / 状态与日志的位置（默认 `~/.gemini/antigravity-cli`、`~/.config/agy-rotate`、`~/.local/state/agy-rotate`） |

## 文件

| 路径 | 内容 |
|---|---|
| `~/.config/agy-rotate/accounts/<邮箱>.json` | 每个账号的 agy 凭证快照（含 refresh_token，0600，目录 0700） |
| `~/.config/agy-rotate/config.json` / `env` | 轮换设置 / 守护进程的代理变量 |
| `~/.local/state/agy-rotate/state.json` | 当前账号、额度快照、切换记录 |
| `~/.local/state/agy-rotate/events.jsonl` | 事件日志 |
| `~/.local/state/agy-rotate/requests.jsonl` | 请求记录（每轮一条，不含提示词与回复内容，0600） |
| `~/.local/state/agy-rotate/daemon.log` | 守护进程日志与崩溃原因（0600） |
| `~/.local/state/agy-rotate/quota-history.jsonl` | 每次查额度的读数（额度估算用，0600，超过 10MB 只留最近 3 万条） |
| `~/.local/state/agy-rotate/backups/` | 每次切换前的凭证文件备份（保留最近 20 份） |
| `~/.gemini/agy-rotate/<账号>/` | Paseo 会话用的影子数据目录（凭证 + 日志各自独立，其余软链接到主目录） |
| `~/.config/agy-rotate/client.json` | 从 agy 二进制里找到的 OAuth client secret（0600） |
| `~/.local/state/agy-rotate/control.token` | 管理页面与 API 的访问令牌（0600） |
| `agy-acp`（链接为 `~/.local/bin/agy-rotate-acp`） | Paseo 启动器；`~/.paseo/config.before-agy-rotate-*.json` 是接入前的 Paseo 配置备份 |

回滚：`agy-rotate uninstall` 停掉守护进程；把 `backups/` 里任意一份备份拷回 `~/.gemini/antigravity-cli/antigravity-oauth-token`（权限 0600），就能恢复到切换前的状态。

## 开发

```sh
node --test     # 纯逻辑；临时目录 + 假 Google 的端到端（同步、写回恢复、自动切换、失效、守护进程 API）；
                # 假 agy（testdata-fake-agy.js）驱动的 ACP 中间层换号继续
```

代码结构：`core.js` 是纯逻辑（额度解析、可用性、排序、节奏打分、5 级冷却状态机、护栏、凭证变化分类）；`google.js` 是只读接口与故障分类；`proxy-transport.js` 是零依赖 HTTP/HTTPS/SOCKS5 代理传输与按账号隔离连接池；`store.js` 负责磁盘与锁；`service.js` 是账号池操作；`server.js` 是守护进程与 API；`acp-proxy.js` 是 ACP 中间层；`ccpa-proxy.js` 是认证保鲜与动态代理/UA 观测代理；`shadow.js` 管影子目录与每账号 `installation_id` 隔离；`paseo.js` 调 Paseo CLI、识别 Paseo 提供方的接入点；`stats.js` 是请求记录的统计；`capacity.js` 是额度容量估算；`swarm.js` 是蜂群看板解析；`updater.js` 是 Git 自动检查与热更新；`agy-acp` 是 Paseo 启动器；`cli.js` 是终端入口；`public/` 是网页。
