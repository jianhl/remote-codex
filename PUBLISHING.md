# 发布 Remote Codex

扩展标识为 `remote-codex-lab.remote-codex`。发布者、扩展名称和版本以 `package.json` 为准。构建使用 Node.js 24 和 npm。请先在 [Marketplace 管理页](https://marketplace.visualstudio.com/manage) 用 Microsoft 账号登录，创建或选择发布者 `remote-codex-lab`。如果已有其他发布者，请在首次发布前同步修改清单和 README 中的扩展标识，并重新打包。

## 手动上传

在项目根目录执行以下命令。

```bash
npm ci
npm test
npm run package
```

在发布者管理页选择 **New extension → Visual Studio Code**，上传根目录生成的 `remote-codex-<版本>.vsix`。更新已有扩展时，在对应扩展的菜单中选择 **Update**。上传后等待 Marketplace 校验完成，再在 VS Code 中搜索 `@id:remote-codex-lab.remote-codex`，核对版本。

手动发布时，用纯版本号标记对应的源码，例如 `0.1.11`。以 `v` 开头的版本标签会触发下面的自动发布工作流，同一版本请只发布一次。

## 通过 GitHub Actions 发布

在发布者的 **Trusted Publishing** 页面创建策略。填写实际 GitHub 仓库所有者、仓库名称和工作流文件名 `publish.yml`，Environment 留空。私有仓库请在策略创建后 48 小时内让工作流完成首次令牌交换。此流程使用 OIDC，无需保存个人访问令牌。详见[微软发布指南](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing)。

将源码推送到 GitHub 后，可在 **Actions → Publish to Visual Studio Marketplace → Run workflow** 选择 `main` 运行。也可推送与清单版本一致的标签触发同一流程。每个版本只需选一种方式发布。普通分支推送不会上架。

后续修订版可在干净的 `main` 分支上运行以下命令。先确认要发布的代码均已提交。

```bash
npm version patch
git push origin main
git push origin "v$(node -p "require('./package.json').version")"
```

如果工作流失败，先查看 Actions 日志和发布者管理页中的版本，再决定是否重试。切勿提交令牌、登录配置或私有工作区截图。
