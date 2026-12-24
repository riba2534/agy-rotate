# 远程网关

## 目标

远程机器安装一次客户端后，直接运行 `agy`。本地 agent 负责接收终端代理和 ACP 请求，中心服务负责账号池和 Cloud Code 转发。

## 中心配置

```bash
agy-rotate setup \
  --remote \
  --public-url https://gateway.example.test \
  --admin-password '<admin-password>' \
  --web-bind 0.0.0.0
make image
make deploy
```

`--public-url` 必须是客户端可访问的 HTTPS 地址。中心服务应放在反向代理、VPN 或家庭网络 ACL 后面。

## 机器注册

管理后台的 `POST /api/admin/bootstrap` 生成一次性注册 token。客户端把 token 提交给 `POST /gateway/v1/register`，中心返回 machine ID 和 machine token。machine token 只在注册响应里返回一次。

```bash
printf '%s' '<bootstrap-token>' | agy-rotate client install \
  --server https://gateway.example.test \
  --token-stdin \
  --name '<machine-name>'
```

客户端文件位于 `~/.config/agy-rotate-client/`。token 文件权限应保持为 `0600`。

## 请求接口

### `GET /gateway/v1/health`

返回网关存活状态。客户端 `client status` 使用此接口。

### `POST /gateway/v1/register`

请求体：

```json
{"token":"<bootstrap-token>","name":"<machine-name>"}
```

成功返回：

```json
{"machine_id":"<id>","machine_token":"agy_machine_<token>"}
```

### `POST /gateway/v1/heartbeat`

使用 `Authorization: Bearer agy_machine_<token>`，更新机器的最后访问时间和客户端版本。

### `POST /gateway/v1/forward`

使用 machine token。请求头包括：

- `X-Agy-Session`
- `X-Agy-Target-Host`
- `X-Agy-Target-Path`
- 可选的 `X-Request-ID`

请求体是原始 Cloud Code 请求体，响应保持上游状态码、必要响应头和流式 body。

转发保证：

- **多目标主机转发**：`AGY_ROTATE_ALLOWED_TARGETS` 在网关初始化时按裸 DNS 主机名校验（拒绝协议、路径、端口与空白，默认 `daily-cloudcode-pa.googleapis.com`，可按需追加如 `cloudcode-pa.googleapis.com`）；请求头 `X-Agy-Target-Host` 必须命中白名单后，按指定主机转发到对应上游。
- **长流式超时豁免与隧道收尾**：`/gateway/v1/forward` 在机器鉴权与目标校验通过后、`/gateway/v1/tunnel` 在启用全双工并建连成功后，会通过 `http.ResponseController` 清除从 Web 服务继承的 `ReadTimeout`/`WriteTimeout`（HTTP/1.1 作用于底层连接，HTTP/2 作用于当前流），避免长耗时 SSE（例如深度思考）、慢链路请求体或隧道被提前截断；未通过鉴权、参数校验或建连失败的请求仍受外层超时约束。HTTP/1.1 隧道在建连前启用全双工并禁用连接复用（`Connection: close`），确保建连失败立即返回 `502` 且收尾不污染后续连接。
- **路径与请求头清洗**：`X-Agy-Target-Path` 仅接受规范的相对路径，拒绝 `//`、控制字符、反斜杠、`#`、原始或编码后的 `.`/`..`/`%2f`/`%5c` 穿越以及 `/healthz`，同时保留 `%3A` 等合法百分号转义和末尾空查询分隔符 `?`。转发前会剔除逐跳头（含 `Connection` 指定的头）、`Authorization`、`Proxy-Authorization`、`Cookie`、`Forwarded`、`X-Forwarded-*`、`X-Real-IP`、`Host`、`X-Request-ID` 与 `X-Agy-*` 内部头。带 `Origin` 或 `Sec-Fetch-*` 的浏览器网页请求返回 `403`。

## 会话租约

会话键为机器、session ID 和额度分组。默认空闲 30 分钟释放。一个账号可被多个会话共享，调度器优先选择活跃会话较少且剩余额度较高的账号。

## 撤销

管理员可以禁用或删除机器。删除机器会删除它的会话记录。客户端遇到 401 时应重新注册。
