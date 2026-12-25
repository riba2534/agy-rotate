# 配置参考

## 服务变量

| 变量 | 示例 | 说明 |
|---|---|---|
| `AGY_ROTATE_DATA` | `/data` | SQLite 和 CA 所在目录 |
| `AGY_ROTATE_WEB_LISTEN` | `0.0.0.0:18120` | Web 和网关监听地址 |
| `AGY_ROTATE_PROXY_LISTEN` | `0.0.0.0:18121` | Cloud Code 代理监听地址 |
| `AGY_ROTATE_PUBLIC_URL` | `https://gateway.example.test` | Web 地址和 OAuth 回调基址 |
| `AGY_ROTATE_PROXY_ADDR` | `localhost:18121` | 页面展示的代理地址 |
| `AGY_ROTATE_CLIENT_ID` | `<client-id>` | OAuth client ID |
| `AGY_ROTATE_CLIENT_SECRET` | `<client-secret>` | OAuth client secret |
| `AGY_ROTATE_REMOTE_ENABLED` | `true` | 开启中心网关 |
| `AGY_ROTATE_ADMIN_PASSWORD_HASH` | `pbkdf2-sha256$...` | 管理员密码哈希 |
| `AGY_ROTATE_BOOTSTRAP_TOKEN` | `<bootstrap-token>` | 首次机器注册 token |
| `AGY_ROTATE_SESSION_IDLE` | `30m` | 会话租约空闲时间 |
| `AGY_ROTATE_ALLOWED_TARGETS` | `daily-cloudcode-pa.googleapis.com` | 允许转发的主机列表 |

## 客户端变量

| 变量 | 说明 |
|---|---|
| `AGY_ROTATE_CLIENT_DIR` | 客户端配置目录 |
| `AGY_ROTATE_REMOTE_SERVER` | `client install` 默认中心地址 |
| `AGY_ROTATE_BYPASS` | 当前 agy 进程绕过 shim |
| `AGY_ROTATE_ALLOW_LOGOUT` | 设为 `1` 时允许执行 `agy logout`。默认由 shim 阻止，避免误清除本机 agy 的登录凭据；只拦命令行的 `agy logout`，不拦界面里的 `/logout` |
| `AGY_ROTATE_SESSION_ID` | 为 shim 指定会话 ID |

## 可选的终端 endpoint

`shim install --endpoint` 和 `client install --endpoint` 仅为终端进程设置 `CLOUD_CODE_URL`，沿用调用方的代理环境。默认的本机代理和远程 agent 均监听回环地址。远程安装跳过 CA，运行时 agent 仍会在会话临时目录初始化 CA，不加载此前的客户端证书包。从默认方式切换到 `--endpoint` 后，此前加入系统信任的 CA 不会自动删除：本机模式可在 macOS 上运行 `agy-rotate ca untrust` 移除，远程模式在 macOS 上如曾写入管理员或系统信任需先执行 `sudo security remove-trusted-cert -d ~/.config/agy-rotate-client/ca.pem` 移除管理员信任再在钥匙串访问中删除对应证书（或直接在钥匙串访问中一并移除），Linux 需手动删除对应系统证书文件并刷新系统证书库。要恢复默认接入方式，请重新安装时省略 `--endpoint`。

## Compose

`agy-rotate setup` 生成 Compose 文件和 `.env`。默认宿主机绑定仅限本机。中心部署应显式设置 `--remote`、`--public-url` 和管理员密码，并由反向代理提供 TLS。

不要把 `.env`、数据库、CA 私钥或 machine token 提交到 Git。
