/** Linux 桌面验收。两个界面都来自真实扩展。新建用户目录和 CODEX_HOME，仅替换模型 HTTP 端点。
 * 官方插件启动时会读 chatgpt.cliExecutable，必须在打开窗口前就把测试启动器准备好。
 */
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { join, isAbsolute } = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: sleep } = require('node:timers/promises');
const pkg = require('../package.json');

async function main() {
  const { RC_VSCODE: code, RC_OFFICIAL_EXTENSION: official, DISPLAY, WAYLAND_DISPLAY, PATH, USER } = process.env;
  assert.ok(process.platform === 'linux' && (DISPLAY || WAYLAND_DISPLAY), '请在 Linux 图形会话中运行');
  assert.ok(isAbsolute(code || '') && isAbsolute(official || ''), '请指定 RC_VSCODE 和 RC_OFFICIAL_EXTENSION');
  const plugin = JSON.parse(readFileSync(join(official, 'package.json'), 'utf8'));
  assert.equal(plugin.publisher + '.' + plugin.name, 'openai.chatgpt');
  const driver = execFileSync('python3', ['-c', "import pathlib,playwright;print(pathlib.Path(playwright.__file__).parent/'driver/package')"],
    { encoding: 'utf8' }).trim();
  const { chromium } = require(driver);
  const home = process.env.HOME = mkdtempSync(join(tmpdir(), 'rc-desktop-'));
  // runtime 在模块初始化时确定常驻目录，必须在测试 HOME 生效后再导入。
  const { createFixture, until } = require('./fixture.ts');
  const { installBridge, launcher, officialDir, setBridgeEnabled } = require('../src/runtime.ts');
  const { serverPid } = require('../src/maintenance.ts');
  const { Client } = require('../src/client.ts');
  const { projectPaths } = require('../src/paths.ts');
  const { workspaceId } = require('../src/workspace.ts');
  const handoff = process.argv[2] === 'handoff';
  const independent = process.argv[2] === 'independent' || handoff;
  const sharedWorkbench = !independent || handoff;
  assert.equal(officialDir, join(home, '.remote-codex', 'official'));
  const extensions = join(home, 'extensions');
  const profile = join(home, 'profile');
  const install = join(extensions, pkg.publisher + '.' + pkg.name + '-' + pkg.version);
  process.env.RC_CODEX = join(official, 'bin', process.arch === 'arm64' ? 'linux-aarch64' : 'linux-x86_64', 'codex');
  let f, proc, page, browser, paths;
  try {
    const title = independent ? 'Standard Codex history' : 'Real official sidebar to shared backend';
    f = await createFixture(title);
    const codexHome = process.env.CODEX_HOME = join(f.dir, 'codex-home');
    const workspace = join(home, 'demo.code-workspace');
    writeFileSync(workspace, JSON.stringify({ folders: [{ path: f.cwd }] }));
    paths = projectPaths(f.cwd, home, sharedWorkbench, true,
      { id: workspaceId(workspace), name: 'demo', roots: [f.cwd], file: workspace });
    mkdirSync(join(profile, 'User'), { recursive: true });
    mkdirSync(extensions);
    cpSync(official, join(extensions, 'openai.chatgpt-' + plugin.version), { recursive: true });
    execFileSync('unzip', ['-q', pkg.name + '-' + pkg.version + '.vsix', '-d', home]);
    renameSync(join(home, 'extension'), install);
    if (sharedWorkbench) installBridge(f.executable, plugin.version, join(install, 'dist/bridge.cjs'));
    // 模拟另一台电脑已经接入，而本机 VS Code 仍通过独立 CLI 打开标准侧栏。
    if (handoff) setBridgeEnabled(true);
    writeFileSync(join(profile, 'User/settings.json'), JSON.stringify({
      'chatgpt.cliExecutable': independent ? f.executable : launcher, 'chatgpt.openOnStartup': true, 'remoteCodex.executable': f.executable,
      'remoteCodex.checkForUpdates': false, 'workbench.startupEditor': 'none', 'workbench.tips.enabled': false,
      'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoCheckUpdates': false,
      'extensions.autoUpdate': false, 'chat.disableAIFeatures': true, 'window.restoreWindows': 'none', 'window.dialogStyle': 'custom',
    }));
    const portFile = join(profile, 'DevToolsActivePort');
    proc = spawn(code, ['--user-data-dir', profile, '--extensions-dir', extensions, '--new-window', '--locale=en',
      '--disable-telemetry', '--disable-updates', '--skip-welcome', '--skip-release-notes', '--disable-gpu',
      '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', workspace], {
      cwd: home, stdio: 'ignore', env: { USER, LANG: 'C.UTF-8', HOME: home, CODEX_HOME: codexHome, PATH,
        DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
    });
    const port = await until(() => existsSync(portFile) && readFileSync(portFile, 'utf8').split('\n')[0], 'VS Code 启动');
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
    page = await until(() => browser.contexts().flatMap(context => context.pages())[0], 'VS Code 工作台窗口');
    page.setDefaultTimeout(15000);
    await page.locator('.monaco-workbench').waitFor();
    // 只信任本次生成的临时目录，兼容启动对话框和工作区信任编辑器两种呈现方式。
    const trust = page.locator('.monaco-dialog-box .monaco-button').filter({ hasText: /Yes, I trust/ }).first();
    const manage = page.getByText('Manage', { exact: true }).first();
    await trust.or(manage).first().waitFor();
    if (await trust.isVisible()) await trust.click();
    else {
      await manage.click();
      await page.locator('.monaco-button').filter({ hasText: /^\s*Trust\s*$/ }).first().click();
      const close = page.locator('[aria-label^="Close Modal Editor"]:visible');
      if (await close.count()) await close.first().click();
    }
    const frame = async selector => {
      for (let i = 0; i < 200; i++) {
        for (const view of page.frames()) if (await view.locator(selector).count().catch(() => 0)) return view;
        await sleep(100);
      }
      throw new Error('未找到扩展界面 ' + selector);
    };
    const sidebar = await frame('.ProseMirror[contenteditable=true]');
    const editor = sidebar.locator('.ProseMirror[contenteditable=true]').first();
    f.setNext(independent ? 'wait' : 'answer');
    await editor.fill(title);
    await editor.press('Enter');
    if (independent) {
      await f.waitRequest();
      const image = join(f.cwd, '命令与历史折叠示例.png');
      cpSync(join(__dirname, 'fixtures/示例.png'), image);
      f.release(false, undefined, '离线执行完成\n\n[查看折叠效果](' + image + ')');
    }
    await sidebar.getByText(/离线执行完成/).first().waitFor();
    const pid = serverPid();
    if (!independent) assert.ok(pid, '官方侧栏必须通过隔离的常驻后台执行');
    const openWorkbench = async () => {
      await page.keyboard.press('F1');
      await page.locator('.quick-input-widget input').first().fill('>Remote Codex: 在编辑器中打开聊天');
      await page.locator('.quick-input-list .monaco-list-row').filter({ hasText: '在编辑器中打开聊天' }).first().click();
      return frame('#effortTrack');
    };
    const workbench = await openWorkbench();
    const open = async () => {
      await workbench.locator('#history').click();
      assert.equal(await workbench.locator('#quickCurrent').getAttribute('aria-selected'), 'true');
      await workbench.locator('#quickList .recent').filter({ hasText: title }).click();
    };
    await open();
    if (handoff) {
      const notice = workbench.locator('#alert').filter({ hasText: '标准 Codex 的独立后台' });
      await notice.waitFor();
      await workbench.locator('#retryThread').click();
      await notice.waitFor();
      assert.match(await workbench.locator('#connection').innerText(), /只读/);
      await workbench.locator('#shareThread').filter({ hasText: '接入标准端…' }).click();
      await page.getByText('启用常驻', { exact: true }).first().click();
      await page.getByText('重新加载窗口', { exact: true }).first().click();
      await until(() => sidebar.isDetached(), '重载旧标准窗口');
      await frame('.ProseMirror[contenteditable=true]');
      const restored = await openWorkbench();
      await restored.locator('#connection').filter({ hasText: '共享' }).waitFor();
      await restored.locator('#timeline .assistant').filter({ hasText: '离线执行完成' }).first().waitFor();
      assert.ok(await restored.locator('#prompt').isEnabled());
      assert.ok(await restored.locator('#syncOfficial').isHidden());
      assert.equal(f.count, 1);
      console.log('识别独立标准窗口占用，接入已有的共享后台后恢复原对话，未重复发送。');
      return;
    }
    if (independent) {
      const preview = async () => {
        await workbench.getByRole('button', { name: '查看折叠效果' }).click();
        await workbench.locator('#pictureViewer img').waitFor();
        await workbench.locator('#closePicture').click();
      };
      await preview();
      assert.ok(await workbench.locator('#prompt').isEnabled());
      f.setNext('wait');
      await editor.fill('Continue in the official sidebar');
      await editor.press('Enter');
      await f.waitRequest();
      // 两个界面同时可见，工作台应在标准侧栏收到答案之前更新，不需切换会话。
      const latest = workbench.locator('#timeline > section.turn');
      await latest.getByText('另一端执行中', { exact: true }).waitFor();
      assert.equal(await latest.getByText('已中断').count(), 0);
      assert.ok(await workbench.locator('#syncOfficial').isVisible());
      assert.ok(await workbench.locator('#interrupt').isHidden());
      const prompt = workbench.locator('#prompt');
      const draft = '独立服务占用时不重复提交';
      await prompt.fill(draft);
      assert.ok(await workbench.locator('#send').isDisabled());
      const answer = f.release();
      await sidebar.getByText(answer).first().waitFor();
      await workbench.locator('#timeline').getByText(answer).first().waitFor();
      assert.equal(await prompt.inputValue(), draft);
      await workbench.locator('#timeline .history-turn > summary').click();
      await preview();
      await prompt.press('Enter');
      await workbench.locator('#shareThread').click();
      await page.getByText('让官方 Codex 界面使用远端常驻服务？', { exact: true }).first().waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await prompt.inputValue(), draft);
      assert.equal(f.count, 2);
      console.log('官方扩展', plugin.version, '标准侧栏继续执行后工作台自动显示进行中和最终答复，历史图片、冲突时保留草稿通过');
      return;
    }
    await workbench.locator('#timeline .assistant').filter({ hasText: '离线执行完成' }).first().waitFor();
    assert.match(await workbench.locator('#connection').innerText(), /共享/);
    assert.ok(await workbench.locator('#syncOfficial').isHidden());
    const file = join(f.cwd, 'approved.txt');
    const cases = [[editor, workbench, '允许本次'], [workbench.locator('#prompt'), sidebar, 'Deny'],
      [editor, workbench, '拒绝']];
    for (const [index, [origin, responder, label]] of cases.entries()) {
      // 回复正文可能先于 turn/completed 到达。此处要启动新一轮，避免把审批测试追加到上一轮。
      await workbench.locator('#activeChats').waitFor({ state: 'hidden' });
      f.setNext('wait');
      const prior = f.count;
      await origin.fill('审批测试 ' + label);
      await origin.press('Enter');
      await f.waitRequest();
      await workbench.locator('#interrupt').waitFor();
      f.release(true);
      const officialButton = sidebar.getByRole('button', { name: 'Allow once', exact: true });
      const remoteButton = workbench.getByRole('button', { name: '允许本次', exact: true });
      await Promise.all([officialButton.waitFor(), remoteButton.waitFor()]);
      await responder.getByRole('button', { name: label, exact: true }).click();
      await Promise.all([officialButton.waitFor({ state: 'hidden' }), remoteButton.waitFor({ state: 'hidden' })]);
      // 仅拒绝命令时，后续模型请求必须继续。中断整轮或重复提交都会使请求次数不符。
      await until(() => f.count >= prior + 2, '审批后继续原轮');
      // 之前的轮次默认折叠，只在展开后才渲染正文。等待新一轮自己的回答。
      const latest = workbench.locator('#timeline > section.turn').filter({ hasText: '审批测试 ' + label });
      await latest.locator('.assistant').filter({ hasText: '离线执行完成' }).waitFor();
      assert.equal(await workbench.locator('#timeline .history-turn').count(), index + 1);
      assert.equal(f.count, prior + 2);
      assert.equal(serverPid(), pid);
      assert.equal(existsSync(file), label === '允许本次');
      if (existsSync(file)) {
        assert.equal(readFileSync(file, 'utf8'), 'remote-codex-approved');
        rmSync(file);
      }
      console.log('官方扩展', plugin.version, '与工作台双向同步通过', label);
    }
  } finally {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (proc?.exitCode === null) proc.kill();
    f?.close();
    // 不接触用户的后台，只清理新 HOME 和临时 CODEX_HOME 对应的测试进程。
    if (paths && existsSync(paths.socket)) {
      let state;
      const client = await Client.connect(paths, s => { state = s; }, () => {}).catch(() => undefined);
      await sleep(200);
      if (state?.turnId) await client?.send({ type: 'interrupt', turnId: state.turnId }).catch(() => {});
      await sleep(400);
      await client?.send({ type: 'stop' }).catch(() => {});
      client?.dispose();
    }
    const pid = existsSync(officialDir) && serverPid();
    if (pid) {
      process.kill(pid, 'SIGTERM');
      await until(() => !serverPid(), '关闭临时后台');
    }
    await sleep(500);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
