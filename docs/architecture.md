# 架构说明

## 组件

| 组件 | 作用 |
|---|---|
| `agy` | 产生模型、额度和会话请求 |
| shim | 把终端模式设置为 HTTPS 代理，把 ACP 模式设置为 Cloud Code endpoint |
| 本地代理 | 处理本机 MITM、目标域名分流和请求重放 |
| 本地 agent | 远程模式下接收 shim 请求，并通过 HTTPS 发送到中心 |
| Web 服务 | 提供状态、OAuth、管理员登录和管理 API |
| gateway | 认证 machine token，校验目标，调用账号池代理 |
| lease scheduler | 绑定机器会话和额度分组，管理空闲释放 |
| pool | 刷新令牌、读取额度、判断账号状态和选择账号 |
| SQLite | 保存账号、冷却、机器、会话和设置 |

## 数据边界

中心服务持有 refresh token 和 access token。远程客户端只持有 machine token。管理 API 不返回账号令牌，请求日志不保存请求体。

## 代理边界

代理只允许配置的 Cloud Code 主机。目标路径必须是相对路径，避免中心网关变成任意上游的开放代理。非 Cloud Code 的终端流量按本机模式的隧道规则处理，不进入账号池重放。

## 账号选择

推理请求按模型归入 Gemini 或 Claude/GPT 分组。中心模式把 `(machine_id, session_id, group)` 作为租约键。同一个键在空闲超时前复用账号，账号认证失效、验证、停用、目标分组冷却或额度耗尽时释放租约。
