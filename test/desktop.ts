/**
 * WSL2 驱动真实 Windows VS Code。扩展来自已构建的 VSIX，测试用户数据和工程均为随机目录。
 * 只使用回环 Responses 服务。先由 Linux 测试客户端绑定已隔离的 Agent，Windows 窗口再加入。
 */
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { Client } from '../src/client';
import { projectPaths } from '../src/paths';
import type { State } from '../src/protocol';
import { createFixture, until } from './fixture';
import { sshTransport } from './transport';

const run = (command: string, ...args: string[]) => execFileSync(command, args, { encoding: 'utf8' }).trim();
const win = (path: string) => run('wslpath', '-w', path);

async function main() {
  const mode = process.argv[2] || 'wsl';
  const diff = ['diff', 'inline', 'narrow'].includes(process.argv[3]);
  const questions = process.argv[3] === 'questions';
  const context = process.argv[3] === 'context';
  const history = process.argv[3] === 'history';
  const picture = process.argv[3] === 'picture';
  const ports = process.argv[3] === 'ports';
  const terminalFailure = process.argv[3] === 'terminal-failure';
  const terminal = terminalFailure || process.argv[3] === 'terminal';
  const busy = process.argv[3] === 'busy';
  const prior = busy ? 1 : 0;
  const remote = mode === 'remote-wsl';
  assert.ok(['wsl', 'ssh', 'unc'].includes(mode) || remote && (picture || diff || questions || context || history || ports || terminal));
  assert.ok(!process.argv[4], '请用 test:upgrade 验证独立版本与旧服务的隔离');
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const vsix = join(process.cwd(), pkg.name + '-' + pkg.version + '.vsix');
  assert.ok(existsSync(vsix), '请先运行 npm run package');
  const driver = run('python3', '-c', "import pathlib,playwright;print(pathlib.Path(playwright.__file__).parent/'driver/package')");
  const temp = run('wslpath', '-u', run('node.exe', '-p', 'require("os").tmpdir()'));
  delete process.env.CODEX_HOME;
  const f = await createFixture();
  const paths = projectPaths(f.cwd);
  const dir = mkdtempSync(join(temp, 'rc-desktop-'));
  let client: Client | undefined;
  let ssh: Awaited<ReturnType<typeof sshTransport>> | undefined;
  let state: State | undefined;
  let other: Client | undefined;
  let otherState: State | undefined;
  let otherPaths: ReturnType<typeof projectPaths> | undefined;
  const origin = createServer((req, res) => res.end('WSL ' + req.url));
  let testPort: number | undefined;
  try {
    run('unzip', '-q', vsix, '-d', dir);
    const extensions = join(dir, 'extensions');
    const install = join(extensions, pkg.publisher + '.' + pkg.name + '-' + pkg.version);
    mkdirSync(extensions);
    renameSync(join(dir, 'extension'), install);
    // 只修改测试扩展的临时副本。WSL / SSH 另起宿主时也要使用本次随机账号目录。
    const entry = join(install, 'dist', remote ? 'extension.cjs' : 'relay.cjs');
    writeFileSync(entry, 'process.env.REMOTE_CODEX_HOME = ' + JSON.stringify(process.env.REMOTE_CODEX_HOME)
      + ';\n' + readFileSync(entry, 'utf8'));
    if (ports) {
      origin.listen(0, '127.0.0.1');
      await once(origin, 'listening');
      const address = origin.address();
      assert.ok(address && typeof address !== 'string');
      testPort = address.port;
      // 只替换临时副本最后一步的浏览器启动。Windows 测试进程会按实际返回的地址访问隔离服务。
      const main = join(install, 'dist/extension.cjs');
      const code = readFileSync(main, 'utf8');
      const open = /vscode\d*\.commands\.executeCommand\("vscode.open", href\)/;
      assert.match(code, open);
      writeFileSync(main, code.replace(open,
        'require("node:fs").appendFileSync(require("node:path").join(__dirname, "../../../opened"), href + "\\n")'));
    }
    if (remote) {
      // Remote-WSL 不继承 Windows 端的 machine 设置。仅给临时开发宿主指定测试 CLI，
      // 避免把测试消息发给日常账号。
      const manifest = join(install, 'package.json');
      const config = JSON.parse(readFileSync(manifest, 'utf8'));
      config.contributes.configuration.properties['remoteCodex.executable'].default = f.executable;
      writeFileSync(manifest, JSON.stringify(config));
    }
    const data = join(dir, 'data', 'User');
    mkdirSync(data, { recursive: true });
    // Windows 项目本身为空，四张图片只放在实际执行端，避免碰巧读到本机文件导致误判。
    const local = join(dir, 'project');
    mkdirSync(local);
    const target = { localFolder: win(local), remoteFolder: f.cwd };
    let mapping: object = { ...target, distribution: process.env.WSL_DISTRO_NAME };
    let sshConfig: string | undefined;
    if (mode === 'ssh') {
      ssh = await sshTransport(f.dir, testPort);
      // Windows 的 OpenSSH 只能读取 Windows 路径。配置和临时密钥限定在测试目录，
      // 只匹配本次启动的回环服务器，不接触日常用户的 SSH 配置。
      copyFileSync(join(f.dir, 'known_hosts'), join(dir, 'known_hosts'));
      // DrvFS 复制到 Windows 后可能继承对其他用户开放的 ACL。先为新空文件设置仅限当前
      // Windows 用户的权限，再写入本次测试专用的密钥。所有路径都经环境变量传递。
      execFileSync('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoProfile', '-Command', [
        "$ErrorActionPreference='Stop'",
        '$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User',
        '$acl=New-Object System.Security.AccessControl.FileSecurity',
        '$acl.SetAccessRuleProtection($true,$false)',
        '$acl.SetOwner($sid)',
        "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))",
        '$key=Join-Path $env:RC_TEST_DIR client',
        'New-Item -ItemType File -Path $key | Out-Null',
        '[System.IO.File]::SetAccessControl($key,$acl)',
        '[System.IO.File]::WriteAllBytes($key,[System.IO.File]::ReadAllBytes($env:RC_TEST_KEY))',
      ].join('; ')], { env: { ...process.env, RC_TEST_DIR: win(dir), RC_TEST_KEY: win(join(f.dir, 'client')),
        WSLENV: 'RC_TEST_DIR:RC_TEST_KEY' } });
      const config = readFileSync(ssh.clientConfig, 'utf8').replaceAll(f.dir, win(dir).replaceAll('\\', '/'));
      const path = join(dir, 'client_config');
      writeFileSync(path, config);
      sshConfig = win(path);
      mapping = { ...target, sshHost: 'test-shared', relayPath: join(install, 'dist/relay.cjs') };
    }
    const legacy = '/home/demo/.remote-codex/official/codex';
    const custom = '/custom/bin/codex';
    writeFileSync(join(data, 'settings.json'), JSON.stringify({
      ...(history && { 'files.simpleDialog.enable': true, 'window.dialogStyle': 'custom' }),
      ...(terminal && { 'chatgpt.cliExecutable': mode === 'ssh' ? custom : legacy, 'chatgpt.openOnStartup': false }),
      ...(process.argv[3] === 'inline' && { 'diffEditor.renderSideBySide': false }),
      ...(process.argv[3] === 'narrow' && { 'diffEditor.renderSideBySideInlineBreakpoint': 5000 }),
      'remoteCodex.executable': f.executable, 'remoteCodex.localBackend': 'wsl',
      ...(!context && { 'remoteCodex.approvalMode': 'automatic' }),
      ...(questions && { 'remoteCodex.approvalTimeoutSeconds': 3 }),
      // 独立测试配置仅允许本机 WSL 的 UNC 主机，直接打开目录时不提供工程映射。
      'security.allowedUNCHosts': mode === 'unc' ? ['wsl.localhost'] : [],
      'remoteCodex.projectMappings': mode === 'unc' || remote ? [] : [mapping], 'remoteCodex.sshConfigFile': sshConfig,
      'workbench.startupEditor': 'none',
      'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoCheckUpdates': false,
      'extensions.autoUpdate': false, 'chat.disableAIFeatures': true, 'window.restoreWindows': 'none',
      'workbench.tips.enabled': false,
    }));
    const config = join(f.dir, 'codex-home', 'config.toml');
    writeFileSync(config, readFileSync(config, 'utf8').replace('model = "gpt-5.4"',
      'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "medium"'));
    const folder = join(f.cwd, '截图');
    mkdirSync(folder);
    copyFileSync(join(__dirname, 'fixtures/示例.png'), join(dir, 'picture-expected.png'));
    writeFileSync(join(f.cwd, '菜单检查.txt'), '只存在于执行端的测试文件');
    const links = ['本地WSL', '本地SSH', '远程WSL', '远程SSH'].map((name, i) => {
      const file = '共享-' + name + '.png';
      copyFileSync(join(__dirname, 'fixtures/示例.png'), join(folder, file));
      return '![' + name + '](<' + join(i < 2 ? folder : '截图', file) + '>)';
    });
    const agentFile = join(install, 'dist', 'agent.cjs');
    client = await Client.connect(paths, s => { state = s; }, () => {},
      () => ({ executable: f.executable, agentFile }));
    await until(() => state?.ready, '隔离测试服务就绪');
    const oldPid = state!.pid;
    if (ports) {
      f.setNext('wait');
      await client.send({ type: 'send', threadId: null, text: '部署版本' });
      await f.waitRequest();
      const address = 'http://127.0.0.1:' + testPort;
      f.release(false, undefined, '- 管理界面：' + address + '/a%2Fb?q=a%26b#top\n- [页面二](' + address + '/second)');
      await until(() => !state?.turnId, '内网地址就绪');
    }
    if (history) {
      const cwd = join(f.dir, 'other-project');
      mkdirSync(cwd);
      const first = join(cwd, '命令与历史折叠示例.png');
      const second = join(f.dir, '查看命令输出示例.png');
      for (const path of [first, second]) copyFileSync(join(__dirname, 'fixtures/示例.png'), path);
      const images = '\n\n[查看折叠效果](' + first + ') · [查看展开效果](' + second + ')';
      otherPaths = projectPaths(cwd);
      other = await Client.connect(otherPaths, s => { otherState = s; }, () => {},
        () => ({ executable: f.executable, agentFile }));
      await until(() => otherState?.ready, '第二个工作区就绪');
      for (const [connection, title] of [[client, '当前工作区任务'], [other, '其他工作区任务']] as const) {
        f.setNext('wait');
        await connection.send({ type: 'send', threadId: null, text: title });
        await f.waitRequest();
        f.release(false, undefined, title + '已完成' + (connection === other ? images : ''));
        await until(() => !state?.turnId && !otherState?.turnId, '历史会话完成');
      }
      await until(() => state?.threadTitle === '核对项目发布进度' && otherState?.threadTitle === '整理其他工作区任务', '两个工作区分别生成标题');
      // 目标服务的另一客户端停在新聊天。恢复历史不能替它切换会话。
      await other.send({ type: 'switch', threadId: null });
      if (mode === 'wsl') {
        // 同时覆盖其他工程已回收的情况，必须在原工作台内从磁盘恢复。
        await other.send({ type: 'stop' });
        other.dispose();
        other = undefined;
        await until(() => !existsSync(otherPaths!.socket), '回收另一工程的服务');
      }
      f.setNext('wait');
    }
    if (picture) {
      const file = join(f.dir, 'calib.png');
      copyFileSync(join(__dirname, 'fixtures/示例.png'), file);
      f.setNext('wait');
      await client.send({ type: 'send', threadId: null, text: '查看临时目录里的校准图' });
      await f.waitRequest();
      f.setNext('wait');
      f.viewImage(file);
      await f.waitRequest();
      const view = await until(() => state?.tasks.at(-1)?.entries.find(e => e.pictures?.[0]?.name === 'calib.png'),
        '后台已收到图片条目');
      const source = view.pictures![0].source!;
      const picture = await client.send({ type: 'image', source });
      assert.ok(picture?.type === 'image');
      assert.deepEqual(Buffer.from(picture.base64, 'base64'), readFileSync(file));
      if (mode === 'ssh') rmSync(file);
    }
    if (busy) {
      await client.send({ type: 'send', threadId: null, text: '常驻服务正在工作' });
      await f.waitRequest();
    }
    const oldThread = state!.threadId;
    const price = join(f.cwd, 'price.ts');
    const gone = join(f.cwd, 'gone.ts');
    if (diff) {
      writeFileSync(price, '// 计算商品总价\nexport function total(price: number, quantity: number) {\n  return price + quantity;\n}\n');
      writeFileSync(gone, 'const value = 1;\n');
      // 显式映射时在本地放置同名文件，必须始终打开执行端的版本。
      writeFileSync(join(local, 'price.ts'), '不应打开的本地副本');
      await client.send({ type: 'send', threadId: null, text: '修正商品总价的计算，并增加说明文件。' });
      await f.waitRequest();
      f.release(false, ['*** Begin Patch', '*** Update File: price.ts', '@@', '-  return price + quantity;',
        '+  return price * quantity;', '*** Add File: note.md', '+商品总价', '+单价乘以数量',
        '*** Update File: gone.ts', '@@', '-const value = 1;', '+const value = 2;', '*** End Patch'].join('\n'));
      await until(() => !state?.turnId && state?.tasks[0].entries.some(e => e.kind === 'files'), '写入真实文件变更');
      assert.equal(readFileSync(gone, 'utf8'), 'const value = 2;\n');
      rmSync(gone); // 模拟在修改完成后从工程外部删除，历史记录仍是一条普通修改。
    }
    if (context) {
      mkdirSync(join(f.cwd, 'src'), { recursive: true });
      writeFileSync(join(f.cwd, 'src/one.ts'), '// ide-selection-marker\n');
      writeFileSync(join(f.cwd, 'src/two.ts'), '// second-tab-marker\n');
    }
    if (terminal) {
      await client.send({ type: 'stop' });
      client.dispose();
      await until(() => !existsSync(paths.socket), '初始服务已退出');
      renameSync(f.executable, f.executable + '.disabled');
      // 远程窗口在首份未就绪快照之后退出。映射窗口则在常驻进程启动前报错。
      if (remote && !terminalFailure) {
        writeFileSync(f.executable, '#!/bin/sh\nmv "$0.disabled" "$0"\nsleep 1\nexit 1\n', { mode: 0o700 });
      } else if (!terminalFailure) {
        const restore = 'if (JSON.parse(Buffer.from(process.argv[2], "base64").toString()).terminalStart) ' +
          'require("node:fs").renameSync(' + JSON.stringify(f.executable + '.disabled') + ', ' + JSON.stringify(f.executable) + ');\n';
        writeFileSync(entry, restore + readFileSync(entry, 'utf8'));
      }
      const helper = join(install, 'dist/terminalStart.cjs');
      writeFileSync(helper, 'require("node:fs").appendFileSync(require("node:path").join(__dirname, "../../../terminal-runs"), "start\\n");\n'
        + readFileSync(helper, 'utf8'));
    }
    const authority = 'vscode-remote://wsl+' + process.env.WSL_DISTRO_NAME;
    const project = remote ? authority + f.cwd : win(mode === 'unc' ? f.cwd : local);
    const child = spawn('node.exe', [win(join(__dirname, 'desktop.cjs')), win(driver), win(dir), project,
      win(process.env.RC_UI_SHOTS || join(process.cwd(), '.tmp/截图')), mode, pkg.version, process.argv[3] || 'fresh',
      ...(remote ? [authority + install] : [])], { stdio: 'inherit' });
    const done = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('桌面窗口退出码 ' + code)));
    });
    if (terminal) {
      if (!terminalFailure) {
        await until(() => existsSync(join(dir, 'terminal-ready')) || child.exitCode !== null, '工作台自动重连', 80000);
        if (child.exitCode !== null) await done;
        client = await Client.connect(paths, s => { state = s; }, () => {});
        assert.ok(state?.ready && state.pid !== oldPid);
        assert.equal(state.threadId, null);
        await client.send({ type: 'stop' });
        client.dispose();
        client = undefined;
      }
      await done;
      assert.ok(!existsSync(paths.socket));
      assert.equal(readFileSync(join(dir, 'terminal-runs'), 'utf8'), 'start\n');
      const settings = JSON.parse(readFileSync(join(data, 'settings.json'), 'utf8'));
      assert.equal(settings['chatgpt.cliExecutable'], mode === 'ssh' ? custom : undefined);
      assert.equal(settings['chatgpt.openOnStartup'], false);
      assert.equal(f.count, 0);
      return;
    }
    if (picture) {
      await done;
      assert.equal(state?.pid, oldPid);
      assert.ok(state?.turnId);
      assert.equal(f.count, 2);
      f.release();
      await until(() => !state?.turnId, '原任务正常完成');
      return;
    }
    if (ports) return await done;
    if (history) {
      const reply = async () => {
        await until(() => f.count > 2 || child.exitCode !== null, '继续其他工程的会话', 70000);
        if (child.exitCode !== null) return;
        await f.waitRequest();
        assert.equal(f.count, 3);
        if (!other) {
          other = await Client.connect(otherPaths!, s => { otherState = s; }, () => {});
          await until(() => otherState?.turnId, '跨工程冷启动后收到追问');
          assert.equal(otherState?.cwd, otherPaths?.cwd);
        } else assert.equal(otherState?.threadId, null);
        assert.equal(otherState?.running?.length, 1);
        assert.equal(state?.threadId, oldThread);
        assert.equal(state?.running?.length, 0);
        f.release(false, undefined, '原工作区收到新消息');
      };
      const response = reply();
      await Promise.allSettled([done, response]);
      await done;
      await response;
      assert.equal(f.count, 3);
      assert.equal(f.titles, 2);
      assert.equal(state?.threadId, oldThread);
      await until(() => otherState?.connections === 1, '已离开其他工程');
      if (mode === 'wsl') {
        assert.equal(otherState?.threadId, null);
        assert.ok(otherState?.lastDeleted);
        assert.equal(otherState.history.length, 0);
        assert.equal(state?.history.length, 1);
      }
      return;
    }
    if (context) {
      const request = async () => {
        await until(() => f.count || child.exitCode !== null, '从当前编辑器提交消息', 60000);
        if (!f.count) return;
        await f.waitRequest();
        f.release(false, undefined, '已核对编辑器上下文');
      };
      await Promise.all([done, request()]);
      assert.deepEqual(f.ide, { path: true, selection: true, tabs: true, untrusted: true });
      assert.equal(f.count, 1);
      console.log('真实 VS Code 编辑器的工程路径、选区和已打开标签已通过 CLI 发送到隔离模型服务。');
      return;
    }
    if (questions) {
      const runCards = async () => {
        await until(() => f.count, '工作台请求问题卡片', 60000);
        await f.waitRequest();
        f.setNext('wait');
        f.release(false, undefined, '有两处需要你在账号页面操作，**不用发送密码或令牌**。\n\n'
          + '1. 本机 SSH 已登录 `demo`，但目标仓库未找到。请点 [创建 GitHub 空仓库](https://github.com/new)，保留私有设置。\n'
          + '2. 本机没有微软发布授权。请登录 [Marketplace 管理页](https://marketplace.visualstudio.com/manage)，'
          + '创建或选择发布者 `remote-codex-lab`。也可在 **Trusted Publishing** 中添加策略。\n\n'
          + '哪一步完成了都可以告诉我，我会继续处理本地工程。');
        await f.waitRequest();
        f.setNext('wait');
        f.ask();
        await f.waitRequest();
        f.ask();
      };
      await Promise.all([done, runCards()]);
      assert.equal(f.count, 4);
      return;
    }
    if (diff) {
      await done;
      assert.match(readFileSync(price, 'utf8'), /return price \* quantity;/);
      assert.ok(!existsSync(gone), '查看缺失文件时不能重新创建文件');
      const settings = JSON.parse(readFileSync(join(data, 'settings.json'), 'utf8'));
      assert.equal(settings['diffEditor.renderSideBySide'], process.argv[3] === 'inline' ? false : undefined);
      assert.equal(settings['diffEditor.renderSideBySideInlineBreakpoint'], process.argv[3] === 'narrow' ? 5000 : undefined);
      assert.equal(settings['diffEditor.useInlineViewWhenSpaceIsLimited'], undefined);
      assert.ok(!existsSync(join(f.cwd, '.vscode/settings.json')));
      return;
    }
    const reply = async () => {
      await f.waitRequest();
      assert.equal(f.lastInput.projectFile, true);
      assert.equal(f.lastInput.image, true);
      assert.deepEqual(f.lastModel, { model: 'gpt-6.3-astra', effort: 'max', tier: mode === 'ssh' ? 'priority' : undefined });
      f.setNext('wait');
      const outside = join(f.dir, '共享-本地WSL.png');
      copyFileSync(join(__dirname, 'fixtures/示例.png'), outside);
      f.viewImage(outside);
      await f.waitRequest();
      rmSync(outside);
      f.setNext('wait');
      f.release(false, undefined, '### 测试图片\n\n| Windows 本地连接 WSL | Windows 本地连接 SSH |\n|---|---|\n| '
        + links.slice(0, 2).join(' | ') + ' |\n| Remote WSL | Remote SSH |\n| ' + links.slice(2).join(' | ') + ' |');
      // 第一个窗口停在原会话，桌面端切到新会话后仍能从原线程观察真实设置和审批。
      await f.waitRequest();
      f.setNext('wait');
      await until(() => f.count === prior + 4 && state?.running?.length === 2 || child.exitCode !== null, '双会话在途', 45000);
      if (child.exitCode !== null) return;
      assert.equal(state?.live?.effort, 'high');
      assert.equal(state?.live?.access, 'ask');
      f.release(true);
      const approval = await until(() => state?.approvals[0], '可见的 Windows 工作台收到审批');
      // WSL 校时可能回拨系统时间。收到审批时把剩余时长换成单调时钟的截止点。
      const waitMs = approval.deadline! - Date.now();
      const due = performance.now() + waitMs;
      assert.ok(waitMs > 8500);
      await until(() => f.count === prior + 5 && !state?.turnId, '默认审批后续请求', 25000);
      assert.ok(performance.now() >= due - 30);
      assert.equal(f.lastModel.effort, 'high');
      assert.equal(readFileSync(join(f.cwd, 'approved.txt'), 'utf8'), 'remote-codex-approved');
      f.release(false, undefined, '第二条会话独立完成');
    };
    const task = (async () => {
      if (busy) {
        await until(() => existsSync(join(dir, 'menu-checked')) || child.exitCode !== null, '检查运行中的任务', 60000);
        assert.equal(state!.pid, oldPid);
        assert.ok(state!.turnId);
        f.setNext('wait');
        f.release(false, undefined, '原任务正常完成');
      }
      await until(() => f.count > prior || child.exitCode !== null, '桌面工作台提交消息', 90000);
      if (f.count > prior) await reply();
    })();
    const results = await Promise.allSettled([done, task]);
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, '桌面窗口或隔离模型端断言失败');
    assert.equal(f.count, prior + 5);
    console.log('Windows VS Code 打包扩展经 ' + mode + ' 提交，模型、图片、双会话、切换审批方式与独立自动模式的 10 秒审批通过');
  } finally {
    if (origin.listening) { origin.closeAllConnections(); origin.close(); }
    ssh?.close();
    if (!other && otherPaths && existsSync(otherPaths.socket))
      other = await Client.connect(otherPaths, s => { otherState = s; }, () => {}).catch(() => undefined);
    if (other) {
      for (const running of otherState?.running ?? []) {
        await other.send({ type: 'switch', threadId: running.id }).catch(() => {});
        if (otherState?.turnId)
          await other.send({ type: 'interrupt', threadId: running.id, turnId: otherState.turnId }).catch(() => {});
      }
      await other.send({ type: 'stop' }).catch(() => {});
      other.dispose();
      if (otherPaths) {
        await delay(500);
        if (!existsSync(otherPaths.socket)) rmSync(otherPaths.dir, { recursive: true, force: true });
      }
    }
    f.close();
    if (terminal && existsSync(paths.socket)) {
      client?.dispose();
      client = await Client.connect(paths, s => { state = s; }, () => {}).catch(() => undefined);
      await delay(100);
    }
    if (state?.turnId) await client?.send({ type: 'interrupt', turnId: state.turnId }).catch(() => {});
    await delay(300);
    await client?.send({ type: 'stop' }).catch(() => {});
    client?.dispose();
    await delay(700);
    if (state?.pid && existsSync(paths.socket)) {
      try { process.kill(state.pid, 'SIGTERM'); } catch { /* 测试服务已退出 */ }
      await delay(500);
    }
    if (!existsSync(paths.socket)) {
      rmSync(paths.dir, { recursive: true, force: true });
      rmSync(f.dir, { recursive: true, force: true });
    }
    // Windows 扩展宿主可能晚于窗口释放日志句柄，DrvFS 在此期间会报 EACCES。
    for (let attempt = 0; ; attempt++) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EACCES' || attempt >= 10) throw error;
        await delay(600);
      }
    }
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
