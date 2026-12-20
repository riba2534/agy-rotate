# 贡献指南

感谢你为 agy-rotate 提交改进。

## 开始之前

- 阅读 [README](README.md) 和 [开发指南](docs/development.md)
- 先搜索现有 issue 和 pull request
- 安全问题请阅读 [SECURITY.md](SECURITY.md)，不要公开披露敏感细节
- 不要提交账号、token、私有地址、机器名、数据库、CA 私钥或生成的部署目录

## 开发流程

1. 从最新默认分支创建分支
2. 保持改动聚焦，补充必要测试和文档
3. 运行 `make test`、`make vet` 和 `git diff --check`
4. 提交 pull request，说明动机、行为变化和验证结果

## 代码要求

- 使用 Go 标准格式化工具
- 错误信息应能帮助用户定位问题
- 日志不得包含令牌、请求体和完整凭据
- 新的远程接口必须校验身份、目标和请求大小
- 修改协议或配置时同步更新 README 和 `docs/`

## Pull request

PR 应使用仓库模板。一个 PR 尽量只解决一个主题。维护者可能要求补充测试、更新文档或拆分过大的改动。
