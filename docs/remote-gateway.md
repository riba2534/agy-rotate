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

## 会话租约

会话键为机器、session ID 和额度分组。默认空闲 30 分钟释放。一个账号可被多个会话共享，调度器优先选择活跃会话较少且剩余额度较高的账号。

## 撤销

管理员可以禁用或删除机器。删除机器会删除它的会话记录。客户端遇到 401 时应重新注册。
