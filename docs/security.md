# 安全设计

## 凭据

- refresh token 只存储在中心或本机服务的 SQLite 数据目录
- machine token 只存储在客户端配置目录，文件权限为 `0600`
- 管理员密码只以 PBKDF2-SHA256 哈希形式配置
- OAuth client secret 不应进入源码、镜像层或 issue
- 日志不记录 token、请求体和完整 machine token

## 网关

- 远程转发必须使用 HTTPS
- `Authorization` 在中心端完成 machine token 认证后由账号池重新设置
- 目标主机必须在允许列表中
- 目标路径必须是相对路径
- 请求体有大小上限
- machine token 可被管理员禁用或删除
- bootstrap token 只用于机器首次注册

## 管理后台

管理员写操作需要登录会话和 CSRF token。登录接口有失败限速。部署时应使用 HTTPS、限制网络入口，并避免把管理后台公开到互联网。

## 本地 MITM

终端模式使用本机 CA 解密指定 Cloud Code 域名。CA 只为允许的 Cloud Code 主机签发证书。远程客户端的 agent 到中心使用普通 HTTPS，不把本地 CA 私钥发送到中心。

## 报告漏洞

不要在公开 issue 中发布 token、账号邮箱、数据库、日志或完整请求。请按照 [SECURITY.md](../SECURITY.md) 的方式私下报告。
