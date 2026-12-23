# 发布 Remote Codex

扩展标识为 `remote-codex-lab.remote-codex`，源码仓库为 `jianhl/remote-codex`。推送版本标签后，GitHub Actions 会测试和打包，在 GitHub Releases 提供 VSIX，再将同一份安装包提交到 Visual Studio Marketplace。

## 准备版本

1. 核对现有发布版本。将 `package.json` 和 `package-lock.json` 更新到同一个版本号。如果当前版本尚未发布，可以直接使用。在准备下一个补丁版本时，可运行 `npm version patch --no-git-tag-version`。
2. 在 `CHANGELOG.md` 顶部补充与该版本号一致的二级标题，如 `## 0.1.30`。GitHub Release 使用这一段更新记录。有安装步骤或兼容性变化时同步更新 `README.md`。
3. 使用 `.nvmrc` 指定的 Node.js 24。在仓库根目录安装依赖、运行测试并校验 VSIX。

```bash
npm ci --ignore-scripts
npm test
npm run package
release_version=$(node -p "require('./package.json').version")
unzip -tq "remote-codex-${release_version}.vsix"
```

## 推送并发布

将代码、清单和文档提交到 `main`，然后从该提交创建并推送版本标签。

```bash
release_version=$(node -p "require('./package.json').version")
git tag -a "v${release_version}" -m "Remote Codex ${release_version}"
git push --atomic origin main "refs/tags/v${release_version}"
```

标签 `v<版本>` 触发 `publish.yml`。只推送 `main` 可以先同步源码。也可在工作流页面对 `main` 手动运行，仅提交 Marketplace。每个版本使用一个发布入口。 [GitHub Actions](https://github.com/jianhl/remote-codex/actions/workflows/publish.yml)

## 验证

1. 在 GitHub Releases 核对标签及 `remote-codex-<版本>.vsix` 附件。 [GitHub Releases](https://github.com/jianhl/remote-codex/releases)
2. 等待 Marketplace 校验并展示该版本，可用 `npx vsce show remote-codex-lab.remote-codex` 查询。打开 WSL 或 SSH 工程时，在该执行端的扩展视图核对已安装版本。 [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=remote-codex-lab.remote-codex)

## Marketplace 授权和手动上传

自动上架使用 Marketplace 的 Trusted Publishing。管理员在发布者 `remote-codex-lab` 的 **Trusted Publishing** 中创建策略，Repository owner 填 `jianhl`，Repository 填 `remote-codex`，Workflow 填 `publish.yml`，Environment 留空。GitHub Actions 通过 OIDC 申请短期凭据。 [微软发布指南](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing)

如果 Actions 的 Marketplace 步骤返回 `401 Unauthorized`，先核对发布者和策略字段，再重跑同一标签对应的工作流。工作流会复用 GitHub Release 已上传的 VSIX。

也可以用发布者账号登录管理页，在 **Remote Codex → Update** 上传 GitHub Release 的 VSIX。如果 Marketplace 已显示该版本，直接完成验证即可。 [Marketplace 管理页](https://marketplace.visualstudio.com/manage)
