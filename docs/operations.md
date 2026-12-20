# 运维手册

## 日常检查

```bash
agy-rotate doctor
agy-rotate status --all
docker compose -f <deploy-dir>/compose.yaml ps
docker compose -f <deploy-dir>/compose.yaml logs --tail=200 agy-rotate
```

## 升级

1. 备份部署目录中的 SQLite 数据库和 CA 私钥
2. 拉取代码并运行 `make test`
3. 构建新镜像
4. 执行 `docker compose up -d`
5. 运行 `doctor` 和一个最小模型请求
6. 检查账号池状态和机器心跳

## 备份

至少备份：

- `data/agy-rotate.db`
- `data/ca.key`
- `.env`
- 远程网关的管理员密码哈希和必要 OAuth profile

备份应加密保存，恢复后检查目录和文件权限。

## 日志

日志用于确认目标主机、路径、账号状态、状态码和耗时。不要把完整日志发送到公开 issue。

## 停机

优先执行：

```bash
docker compose -f <deploy-dir>/compose.yaml stop
```

客户端会在中心不可用时按 shim 的配置回退或返回错误。生产环境建议显式设置是否允许回退，避免误用个人账号。
