# overseas-proxy — 开发机上给 agy 一条稳定的海外出口

开发机直接出境很差：到海外飞连节点的 TCP 建连 3 秒内失败 23%–70%，UDP 基本不通，所以 agy 要用的海外节点连不稳。CN 节点（CN-LF1）的出口 Google 又不认（agy 报 `User location is not supported`）。

这里的做法是两层隧道：**CN-LF1 只做运输，出口用海外节点**。

```
agy ──> 127.0.0.1:23457  corplink-web-sg ══ 海外节点（默认 SG-M1）的 WireGuard 隧道 ══> 海外节点 ──> Google
                              │  WireGuard 外层包（加密）经 SOCKS5 交给
                              └─> corplink-web（CN-LF1 隧道）──> 字节网络出境 ──> 海外节点公网 IP
```

Google 看到的来源是海外节点的 IP；CN-LF1 只转发加密包。开发机实测（2026-11-23，带 3 个 agy 会话的真实负载，30 次）：SG-M1 成功 30/30，min 233 / p50 242 / p90 355 / max 796 ms。改造前直连 SG-5，同样 30 次有过全部失败，好的时候 p50 6.3 s。

## 文件

| 文件 | 作用 |
| --- | --- |
| `build-image.sh` | 拉 corplink-web 的 `feat/upstream-socks5` 分支、跑测试、编译，叠到现有 corplink-web 镜像上（不需要 buildx） |
| `deploy-sg-container.sh` | 首次：复制 CN 容器数据卷、建 docker 网络、生成代理密码和 `~/.config/antigravity-sg/proxy.env`；之后：只换镜像，旧容器改名保留 |
| `antigravity-sg` | agy 的包装：探活，不通就重连（按 SG-M1 → SG-3 → JP-1 → IND-2 选节点），再带上代理变量启动 agy |
| `antigravity-sg-watch` + `systemd/` | 每分钟探活，失败自动恢复；每 10 分钟用真实 agy 冒烟一次 |
| `agy-session-reviver` + `systemd/` | 每 5 分钟检查，隧道恢复后把卡了 15 分钟以上的 Paseo 会话 reload |
| `eval-nodes.sh` | 用临时容器逐个评测节点（不影响正在用的容器） |
| `install.sh` | 安装上面三个脚本和定时器 |

## 部署

前提：开发机上已有一个登录好、能用的 CN 隧道容器 `corplink-web`（SOCKS 免认证、`socks_udp_enabled: true`）；能 `sudo -n docker`；Go ≥ 1.23；已安装 `agy`；能用 SSH 读私有仓库 `nwverse/corplink-web`。

corplink-web 的改动在该仓库 `feat/upstream-socks5` 分支（基于上游 `2159cf4`，未合入 main）：`CORPLINK_UPSTREAM_SOCKS5` 让 TCP 节点经 SOCKS5 CONNECT、UDP 节点经 SOCKS5 UDP ASSOCIATE 连接，并修复 UDP ASSOCIATE 被 10 秒握手超时切断的问题。CN 容器如果用的是上游 #215 之后的版本，UDP 关联会随控制连接一起拆掉，必须也换成这个分支构建的镜像；更早的版本不受影响。

```sh
cd overseas-proxy
./build-image.sh corplink-web:upstream-socks   # 已有本地 clone 时加 CORPLINK_SRC=<目录>
./deploy-sg-container.sh corplink-web:upstream-socks
./install.sh
antigravity-sg --check                 # 首次用 --check；--force-reconnect 会故意避开当前节点
antigravity-sg --model gemini-3.8-flash-low --effort low -p 'reply exactly: OK'
```

Paseo：antigravity 提供方的 command 改为 `["<HOME>/.local/bin/antigravity-sg", "acp"]`；同时用 agy-rotate 时设 `ANTIGRAVITY_SG_BIN=<HOME>/.local/bin/agy-rotate-acp`，并用 `agy-rotate install --proxy-env ~/.config/antigravity-sg/proxy.env --rewrite-env` 让查额度也走同一个出口。

## 排障

- `docker logs corplink-web-sg | grep -cE 'lookup FAILED|reusing last answer'` 与 `grep -c 'resolved \['` 的比值就是隧道内 DNS 失败率，正常应接近 0。
- 面板显示 connected 不代表能用，以 `curl` 经代理访问 `https://www.gstatic.com/generate_204` 和 agy 冒烟为准。
- SG 容器依赖 `corplink-web`：它停了，海外出口也断。
- 换节点：`ANTIGRAVITY_SG_NODE_ID` / `ANTIGRAVITY_SG_NODE_NAME` / `ANTIGRAVITY_SG_FALLBACK_NODES`；先用 `eval-nodes.sh` 评测。
- 回滚：`deploy-sg-container.sh` 输出的 `docker rename` 命令。
