# 故障排查

## 服务未启动

检查：

```bash
docker compose -f <deploy-dir>/compose.yaml ps
docker compose -f <deploy-dir>/compose.yaml logs --tail=200 agy-rotate
agy-rotate healthcheck
```

确认数据目录可写、OAuth client secret 存在、监听端口没有冲突。

## `agy` 没有走代理

运行：

```bash
which -a agy
agy-rotate doctor
```

确保 shim 位于原版 agy 之前。编辑器如果配置了原版二进制绝对路径，会绕过 shim。ACP 可显式确认 `--cloud_code_endpoint`。

## 终端模式证书错误

重新运行 `agy-rotate ca trust`。确认信任的是当前部署数据目录生成的证书。只把证书安装到自己控制的机器，不要通过聊天或公开仓库分享 CA 私钥。

## 远程客户端注册失败

- 检查中心 URL 是 HTTPS
- 检查 bootstrap token 是否过期或已经使用
- 检查 Caddy、VPN 或防火墙是否允许中心网关路径
- 检查管理后台中机器是否被禁用

## 远程请求 401

machine token 已被删除、禁用或客户端配置损坏。删除本地客户端配置后重新注册：

```bash
agy-rotate client uninstall
printf '%s' '<bootstrap-token>' | agy-rotate client install --server https://gateway.example.test --token-stdin --name '<machine-name>'
```

## 账号不可用

看板里的账号状态会区分额度耗尽、需验证、需重新授权、服务条款停用和临时检查失败。先处理 Google 提示，再点击重新检查。
