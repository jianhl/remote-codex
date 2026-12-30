// 仅由 desktop.ts 调用。在 Windows 使用独立临时用户数据和扩展目录，自动化只连接自己启动的测试窗口。
const { join } = require('node:path');
const { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, cpSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const assert = require('node:assert/strict');
const [, , driver, root, project, shots, mode, version, scenario, development] = process.argv;
const { chromium } = require(driver);
const diff = ['diff', 'inline', 'narrow'].includes(scenario);

async function wait(get, name, max = 20000) {
  const deadline = Date.now() + max;
  while (Date.now() < deadline) {
    const v = await get();
    if (v) return v;
    await sleep(150);
  }
  throw new Error('超时，' + name);
}

async function run() {
  const exe = [process.env.LOCALAPPDATA + '\\Programs', process.env.ProgramFiles]
    .map(base => join(base, 'Microsoft VS Code', 'Code.exe')).find(file => existsSync(file));
  assert.ok(exe, '未找到 VS Code');
  const profile = join(root, 'data');
  // 在临时开发宿主中用真实 WSL 扩展打开隔离工程，无须替换远程主机上日常使用的扩展。
  if (development) {
    const installed = join(process.env.USERPROFILE, '.vscode', 'extensions');
    const wsl = readdirSync(installed).filter(name => name.startsWith('ms-vscode-remote.remote-wsl-')).sort().at(-1);
    assert.ok(wsl, '未安装 WSL 扩展');
    cpSync(join(installed, wsl), join(root, 'extensions', wsl), { recursive: true });
  }
  const folder = development ? ['--disable-extension', 'openai.chatgpt', '--extensionDevelopmentPath=' + development,
    '--folder-uri=' + project] :
    mode === 'unc' ? ['--folder-uri', require('node:url').pathToFileURL(project).href] : [project];
  const proc = spawn(exe, ['--user-data-dir', profile, '--extensions-dir', join(root, 'extensions'),
    '--new-window', '--skip-welcome', '--skip-release-notes', '--disable-telemetry', '--disable-updates',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', ...folder],
  { stdio: 'ignore', cwd: root });
  let browser;
  let page;
  try {
    const portFile = join(profile, 'DevToolsActivePort');
    const port = await wait(() => {
      if (proc.exitCode !== null) throw new Error('VS Code 测试进程提前退出，退出码 ' + proc.exitCode);
      return existsSync(portFile) && readFileSync(portFile, 'utf8').split('\n')[0];
    }, '测试窗口启动');
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
    page = await wait(async () => {
      for (const p of browser.contexts().flatMap(c => c.pages())) {
        if (await p.locator('.monaco-workbench').count().catch(() => 0)) return p;
      }
    }, '工作台');
    page.setDefaultTimeout(11000);
    await page.locator('.monaco-workbench').first().waitFor();
    // 仅对本次随机生成、只有测试材料的工程接受信任提示。
    let managingTrust = false;
    await wait(async () => {
      const trust = page.locator('.monaco-dialog-box .monaco-button').filter({ hasText: /Yes, I trust|是的，我信任/i }).first();
      if (await trust.isVisible()) { await trust.click(); return false; }
      // UNC 文件夹有时直接进入受限模式。只对本脚本在 WSL 中创建的随机测试工程执行
      // “管理工作区信任 → 信任”，不关闭工作区信任功能，也不将其父目录标为受信任。
      if (mode === 'unc' && project.startsWith('\\\\wsl.localhost\\') && project.includes('\\.remote-codex-test-')) {
        const accept = page.locator('.monaco-button').filter({ hasText: /^\s*(Trust|信任)\s*$/ }).first();
        if (managingTrust && await accept.isVisible()) { await accept.click(); return false; }
        const manage = page.getByText('Manage', { exact: true }).first();
        if (!managingTrust && await manage.isVisible() && await page.getByText(/Restricted Mode is intended/).count()) {
          managingTrust = true;
          await manage.click();
          return false;
        }
      }
      return page.locator('.statusbar-item').filter({ hasText: 'Remote Codex' }).first().isVisible();
    }, '等待扩展激活');
    // 确认信任后焦点在信任编辑器。此时从状态栏打开侧栏，另外两种入口通过命令面板打开编辑器。
    await sleep(1000);
    if (managingTrust && await page.locator('.monaco-modal-editor-block').count()) {
      // 新版 VS Code 在模态编辑器中管理工作区信任。确认成功后先关闭该编辑器，再操作状态栏。
      await page.keyboard.press('Escape');
      await page.locator('.monaco-modal-editor-block').first().waitFor({ state: 'hidden' });
    }
    if (mode === 'unc' || diff || scenario === 'context' || (development && scenario === 'questions')) {
      await page.locator('.statusbar-item').filter({ hasText: 'Remote Codex' }).first().click();
    } else {
      await page.keyboard.press('F1');
      await page.locator('.quick-input-widget input').first().fill('>Remote Codex: 在编辑器中打开聊天');
      await page.locator('.quick-input-list .monaco-list-row').filter({ hasText: '在编辑器中打开聊天' }).first().click();
    }
    const frame = await wait(async () => {
      for (const f of page.frames()) if (await f.locator('#effortTrack').count().catch(() => 0)) return f;
    }, 'Remote Codex Webview');
    if (scenario === 'terminal-failure') {
      await frame.locator('#startInTerminal').waitFor({ timeout: 45000 });
      assert.match(await frame.locator('#alert').innerText(), /VS Code 终端自动启动失败/);
      assert.match(await frame.locator('#alert').innerText(), /remoteCodex.executable/);
      assert.equal(await frame.locator('#reconnect').isVisible(), true);
      await sleep(1200);
      assert.equal(await frame.locator('#startInTerminal').isVisible(), true);
      console.log(mode, '执行端缺少 CLI 时只自动重试一次，保留错误和手动重试入口');
      return;
    }
    if (scenario === 'terminal') {
      const button = frame.locator('#startInTerminal');
      assert.equal(await frame.locator('#enableOfficial, #shareThread, #syncOfficial, #pasteQuote').count(), 0);
      try {
        await frame.locator('#connection.online').waitFor({ timeout: 45000 });
        await frame.locator('#prompt:enabled').waitFor();
      } catch (error) {
        console.error(await frame.locator('#alert').innerText());
        throw error;
      }
      assert.equal(await button.isVisible(), false);
      assert.match(await frame.locator('#connection').innerText(), /常驻/);
      writeFileSync(join(root, 'terminal-ready'), '');
      await button.waitFor();
      assert.match(await frame.locator('#alert').innerText(), /常驻服务已停止/);
      console.log(mode, 'VS Code 终端自动启动并重连，全程无点击或输入，主动停服后未重启');
      return;
    }
    if (scenario === 'picture') {
      const analysis = frame.locator('#timeline .progress').filter({ hasText: '查看图片' });
      await analysis.waitFor();
      if (await analysis.getAttribute('open') === null) await analysis.locator(':scope > summary').click();
      const thumb = analysis.locator('.image-step .picture-thumbnail img');
      await thumb.waitFor();
      assert.equal(await thumb.evaluate(img => img.naturalWidth), 960);
      assert.doesNotMatch(await analysis.innerText(), /只显示当前工程内的图片/);
      await thumb.click();
      await frame.locator('#pictureViewer').waitFor();
      assert.equal(await frame.locator('#pictureViewer span').innerText(), 'calib.png');
      await frame.locator('#closePicture').click();
      console.log(mode, '任务运行中，查看图片直接显示 calib.png，点击放大通过');
      return;
    }
    if (scenario === 'ports') {
      const links = frame.locator('#timeline .address-link');
      const forwards = frame.getByRole('button', { name: '通过端口转发打开', exact: true });
      const items = page.locator('.quick-input-list .monaco-list-row');
      const option = text => items.filter({ hasText: text }).first();
      const file = join(root, 'opened');
      const opened = n => wait(() => existsSync(file) && readFileSync(file, 'utf8').trim().split('\n')[n], '浏览器目标');
      const menu = async (link, forwarded) => {
        await option('直接打开').waitFor({ state: 'hidden' });
        await link.click();
        await option('通过端口转发打开').waitFor();
        assert.equal(await option('删除转发端口').isVisible(), forwarded);
      };
      await menu(links.first(), false);
      await option('直接打开').click();
      const direct = await opened(0);
      assert.equal(direct, await links.first().textContent());
      await option('直接打开').waitFor({ state: 'hidden' });
      assert.equal(await forwards.count(), 2);
      await forwards.first().click();
      const local = new URL(await opened(1));
      assert.equal(await option('直接打开').isVisible(), false);
      assert.notEqual(local.port, new URL(direct).port);
      assert.equal(local.hash, '#top');
      const get = async url => (await fetch(url, { signal: AbortSignal.timeout(10000) })).text();
      assert.equal(await get(local), 'WSL /a%2Fb?q=a%26b');
      await forwards.last().press('Enter');
      const second = new URL(await opened(2));
      assert.equal(second.host, local.host);
      assert.equal(await get(second), 'WSL /second');
      await menu(links.last(), true);
      await option('通过端口转发打开').click();
      assert.equal(await opened(3), second.href);
      await menu(links.first(), true);
      await option('删除转发端口').click();
      await page.getByText(/已删除转发端口/).first().waitFor();
      await menu(links.last(), false);
      await page.keyboard.press('Escape');
      await assert.rejects(get(local));
      await wait(() => new Promise(resolve => {
        const socket = require('node:net').connect(Number(local.port), local.hostname);
        socket.once('connect', () => { socket.destroy(); resolve(false); });
        socket.once('error', error => resolve(error.code === 'ECONNREFUSED'));
      }), '删除后本机端口停止监听', 6000);
      console.log(mode, '真实工作台原链接直接打开、旁边按钮一键建立转发、跨页面与菜单复用、删除和停用通过');
      return;
    }
    if (scenario === 'history') {
      const history = frame.getByRole('button', { name: '查看历史记录' });
      const tabs = frame.locator('#quickTabs');
      const rows = frame.locator('#quickList .recent');
      const prompt = frame.locator('#prompt');
      const count = () => browser.contexts().flatMap(c => c.pages()).length;
      const original = count();
      await frame.locator('#timeline').getByText('当前工作区任务已完成').waitFor();
      await frame.locator('#title').filter({ hasText: '核对项目发布进度' }).waitFor();
      await prompt.fill('留在原聊天的草稿');
      const rename = async (button, title) => {
        await button.click();
        const name = frame.locator('#chatName');
        await name.fill(title);
        await name.press('Enter');
        await frame.locator('#renameDialog').waitFor({ state: 'hidden' });
      };
      const localTitle = '本周发布计划';
      const otherTitle = '外部工程待复核';
      await rename(frame.locator('#renameCurrent'), localTitle);
      await frame.locator('#title').filter({ hasText: localTitle }).waitFor();
      assert.equal(await prompt.inputValue(), '留在原聊天的草稿');
      await history.click();
      await rows.filter({ hasText: localTitle }).waitFor();
      assert.equal(await rows.count(), 1);
      await tabs.getByText('全部工作区').click();
      await rows.filter({ hasText: '整理其他工作区任务' }).waitFor();
      assert.equal(await rows.count(), 2);
      const external = frame.locator('#quickList .chat-row').filter({ hasText: '整理其他工作区任务' });
      await external.hover();
      await rename(external.locator('.rename-chat'), otherTitle);
      await rows.filter({ hasText: otherTitle }).click();
      await frame.locator('#timeline').getByText('其他工作区任务已完成').waitFor();
      await frame.locator('#title').filter({ hasText: otherTitle }).waitFor();
      assert.equal(await frame.locator('#library').isVisible(), false);
      assert.equal(count(), original);
      assert.equal(await prompt.inputValue(), '');
      for (const name of ['查看折叠效果', '查看展开效果']) {
        await frame.getByRole('button', { name, exact: true }).click();
        const viewer = frame.locator('#pictureViewer');
        await viewer.waitFor();
        assert.equal(await viewer.locator('span').innerText(), name);
        await wait(() => viewer.locator('img').evaluate(img => img.complete && img.naturalWidth === 960), name);
        await frame.locator('#closePicture').click();
      }
      console.log(mode, '跨工作区历史的两条中文图片链接均可打开原图');
      await prompt.fill('继续原会话');
      await prompt.press('Enter');
      await frame.locator('#timeline').getByText('原工作区收到新消息').waitFor();
      await history.click();
      assert.equal(await tabs.getByText('当前工作区').getAttribute('aria-selected'), 'true');
      await rows.filter({ hasText: localTitle }).waitFor();
      assert.equal(await rows.count(), 1);
      await rename(frame.locator('#quickList .rename-chat'), '本周发布完成');
      await rows.filter({ hasText: '本周发布完成' }).waitFor();
      await rows.first().click();
      await frame.locator('#timeline').getByText('当前工作区任务已完成').waitFor();
      await frame.locator('#title').filter({ hasText: '本周发布完成' }).waitFor();
      assert.equal(await prompt.inputValue(), '留在原聊天的草稿');
      await history.click();
      await tabs.getByText('全部工作区').click();
      await rows.filter({ hasText: otherTitle }).click();
      await frame.locator('#timeline').getByText('原工作区收到新消息').waitFor();
      await frame.locator('#new').click();
      await frame.locator('#recent').getByText('本周发布完成', { exact: true }).waitFor();
      assert.equal(await prompt.inputValue(), '');
      assert.equal(await frame.locator('#recent').getByText(otherTitle).count(), 0);
      assert.equal(count(), original);
      console.log(mode, '真实 VS Code 重命名当前及跨工作区聊天、原面板直接打开、继续执行、切回和草稿隔离通过');
      if (mode === 'wsl') {
        assert.equal(await frame.locator('#mode').innerText(), '帮我批准');
        await frame.locator('#mode').click();
        await frame.locator('#options [data-access=ask]').click();
        await prompt.fill('保留新聊天草稿');
        await history.click();
        await tabs.getByText('全部工作区').click();
        const row = frame.locator('#quickList .chat-row').filter({ hasText: otherTitle });
        const picker = page.locator('.quick-input-widget:visible input').first();
        const path = join(root, '导出工作区.rcchat');
        await row.hover();
        await row.locator('.export-chat').click();
        await picker.waitFor();
        assert.ok((await picker.inputValue()).endsWith(otherTitle + '.rcchat'));
        await picker.fill(path);
        await picker.press('Enter');
        const include = page.locator('.monaco-dialog-box:visible').filter({ hasText: '工程外图片' });
        await include.locator('.monaco-button').filter({ hasText: '包含这些图片' }).click();
        await wait(() => existsSync(path) && readFileSync(path, 'utf8').includes('原工作区收到新消息'), '导出完整记录');
        assert.equal(await prompt.inputValue(), '保留新聊天草稿');
        const upload = frame.locator('#importChat');
        await upload.click();
        await picker.waitFor();
        await picker.press('Escape');
        assert.equal(await prompt.inputValue(), '保留新聊天草稿');
        await upload.click();
        await picker.waitFor();
        await picker.fill(path);
        await picker.press('Enter');
        await frame.locator('#quick').waitFor({ state: 'hidden' });
        await frame.locator('#timeline').getByText('原工作区收到新消息').waitFor();
        assert.equal(await frame.locator('#mode').innerText(), '请求批准');
        await frame.locator('#timeline .history-turn > summary').first().click();
        for (const name of ['查看折叠效果', '查看展开效果']) {
          await frame.getByRole('button', { name, exact: true }).click();
          const viewer = frame.locator('#pictureViewer');
          await viewer.waitFor();
          await wait(() => viewer.locator('img').evaluate(img => img.complete && img.naturalWidth === 960), name);
          await frame.locator('#closePicture').click();
        }
        await frame.locator('#new').click();
        await wait(async () => (await prompt.inputValue()) === '保留新聊天草稿', '导入后原草稿仍保留');
        assert.equal(await frame.locator('#mode').innerText(), '请求批准');
        await history.click();
        await rows.filter({ hasText: otherTitle }).waitFor();
        assert.equal(await rows.count(), 2);
        console.log(mode, '默认 .rcchat 跨工作区导出、取消选择、导入新会话、切回草稿和工作区审批方式通过');
        const remove = async (folder, confirm, draft = '保留新聊天草稿') => {
          await row.hover();
          await row.locator('.rename-chat + .delete-chat').click();
          const modal = page.locator('.monaco-dialog-box:visible').filter({ hasText: '永久删除这条聊天' });
          await modal.waitFor();
          const detail = await modal.innerText();
          assert.ok(detail.includes(otherTitle) && detail.includes('.remote-codex-test-') && detail.includes('/' + folder));
          if (confirm) await modal.locator('.monaco-button').filter({ hasText: '删除' }).click();
          else await page.keyboard.press('Escape');
          await modal.waitFor({ state: 'hidden' });
          if (confirm) await row.waitFor({ state: 'detached' });
          else await row.waitFor();
          await wait(async () => (await prompt.inputValue()) === draft, '确认删除后展示正确的草稿');
        };
        await rows.filter({ hasText: otherTitle }).click();
        await frame.locator('#timeline').getByText('原工作区收到新消息').waitFor();
        await prompt.fill('仅属于导入会话的草稿');
        await history.click();
        await remove('project', false, '仅属于导入会话的草稿');
        await remove('project', true);
        await frame.locator('#timeline').getByText('原工作区收到新消息').waitFor({ state: 'hidden' });
        assert.equal(await rows.count(), 1);
        await tabs.getByText('全部工作区').click();
        await rows.filter({ hasText: otherTitle }).waitFor();
        await remove('other-project', true);
        await rows.filter({ hasText: '本周发布完成' }).waitFor();
        assert.equal(await rows.count(), 1);
        console.log(mode, 'VS Code 首条消息自动命名、取消删除、确认删除当前及其他工作区的同名记录通过');
      }
      return;
    }
    if (scenario === 'context') {
      // 从真实文本编辑器转到侧栏，确保 VS Code 的选区、焦点和标签事件均到达扩展宿主。
      for (const [name, marker] of [['two.ts', 'second-tab-marker'], ['one.ts', 'ide-selection-marker']]) {
        await page.keyboard.press('Control+p');
        await page.locator('.quick-input-widget input').first().fill('src/' + name);
        await page.locator('.quick-input-list .monaco-list-row').filter({ hasText: name }).first().click();
        await page.locator('.monaco-editor .view-lines').filter({ hasText: marker }).first().click();
      }
      await page.keyboard.press('Control+a');
      const prompt = frame.locator('#prompt');
      await prompt.fill('核对当前编辑器');
      await prompt.press('Enter');
      await frame.locator('#timeline .assistant').filter({ hasText: '已核对编辑器上下文' }).waitFor();
      return;
    }
    if (scenario === 'questions') {
      const card = frame.locator('.question');
      const choices = frame.locator('#timeline .reply-options .choice');
      const field = card.locator('textarea');
      const prompt = frame.locator('#prompt');
      const shot = async name => card.screenshot({ path: join(shots, mode + '-' + name + '.png') });
      await frame.locator('#add').click();
      await frame.locator('#addPlan').click();
      const plan = frame.locator('#planMode');
      await plan.hover();
      assert.equal(await plan.getAttribute('aria-label'), '关闭计划模式');
      assert.ok(await plan.locator('svg').isHidden());
      await plan.click();
      await plan.waitFor({ state: 'hidden' });
      await prompt.fill('准备发布扩展');
      await prompt.press('Enter');
      await card.waitFor();
      assert.equal(await choices.count(), 2);
      assert.equal(await card.locator('.choice').count(), 0);
      assert.equal(await frame.locator('#timeline .reply-options a').count(), 2);
      assert.ok(await card.locator('.primary').isDisabled());
      await frame.locator('#timeline .assistant').last().screenshot({ path: join(shots, mode + '-正文选项.png') });
      await wait(async () => await choices.first().getAttribute('aria-checked') === 'true', '自动选中首项');
      await frame.locator('#chat').screenshot({ path: join(shots, mode + '-待确认.png') });
      await field.fill('先继续可以独立完成的工作');
      assert.equal(await choices.first().getAttribute('aria-checked'), 'false');
      await card.locator('.primary').click();
      await frame.locator('#timeline .user').filter({ hasText: '先继续可以独立完成的工作' }).waitFor();
      await card.locator('.question-title').filter({ hasText: '报告使用哪种格式' }).waitFor();
      await frame.locator('#interrupt').waitFor();
      await prompt.fill('补充要求');
      assert.ok(await frame.locator('#send').isVisible());
      assert.ok(await frame.locator('#interrupt').isHidden());
      await prompt.fill('');
      assert.ok(await frame.locator('#interrupt').isVisible());
      await card.locator('.countdown').filter({ hasText: '已取消倒计时' }).waitFor();
      await sleep(3300);
      assert.ok(await card.isVisible(), '输入后不能在原截止时间自动提交');
      await card.locator('.choice').last().click();
      await card.locator('.primary').click();
      await card.locator('.countdown').filter({ hasText: '自动提交第 1 项' }).waitFor();
      await shot('工具提问');
      await frame.locator('#autoResult').filter({ hasText: '已提交第 1 项 · 简短' }).waitFor({ timeout: 16000 });
      assert.equal(await card.count(), 0);
      console.log('真实工作台正文首项、改写确认、输入取消计时及后续工具提问自动提交首项通过');
      return;
    }
    if (diff) {
      if (scenario === 'diff' && await page.locator('.part.sidebar:visible').count()) {
        await page.keyboard.press('Control+b');
        await page.locator('.part.sidebar:visible').waitFor({ state: 'hidden' });
      }
      await frame.locator('#changeFiles').filter({ hasText: '此智能体修改了 3 个文件' }).waitFor();
      assert.equal(await frame.locator('#changeLines').textContent(), '+4  -2');
      await frame.locator('#viewChanges').click();
      assert.equal(await frame.locator('#changeList .change').count(), 3);
      await frame.locator('#viewChanges').click();
      const file = frame.locator('#timeline .change').filter({ hasText: 'price.ts' });
      await frame.locator('#timeline .changes > summary').click();
      await file.locator('summary code').click();
      await file.locator('.addition').dblclick();
      await sleep(400);
      assert.equal(await page.locator('.monaco-diff-editor:visible').count(), 0, '双击代码不能打开对比');
      await file.locator('.open-file + .review-file').click();
      const left = page.locator('.monaco-diff-editor:visible .original .view-lines').first();
      const right = page.locator('.monaco-diff-editor:visible .modified .view-lines').first();
      await right.waitFor();
      await sleep(800);
      const path = name => join(shots, 'VSCode-' + mode.toUpperCase() + '-' + scenario + '-' + name + '.png');
      await page.screenshot({ path: path('左右对比'), scale: 'css' });
      const l = await left.boundingBox(), r = await right.boundingBox();
      console.log('对比区坐标', l?.x, r?.x);
      assert.ok(l && r && r.x > l.x + 60, '两个编辑区应左右排列');
      assert.match(await left.innerText(), /return\s+price\s+\+\s+quantity/);
      assert.match(await right.innerText(), /return\s+price\s+\*\s+quantity/);
      for (const side of [left, right]) assert.match(await side.innerText(), /计算商品总价/);
      await file.locator('.open-file').click();
      await page.locator('.monaco-diff-editor:visible').first().waitFor({ state: 'hidden' });
      const editor = page.locator('.editor-instance .monaco-editor:visible .view-lines').first();
      await editor.waitFor();
      assert.match(await editor.innerText(), /return\s+price\s+\*\s+quantity/);
      assert.equal(await file.locator('pre').isVisible(), true);
      await page.screenshot({ path: path('打开文件'), scale: 'css' });
      if (mode === 'unc' || development) {
        // 在隔离工程的编辑器里临时输入再撤销，确认按钮打开了可编辑文件。
        await page.keyboard.press('Control+End');
        await page.keyboard.insertText('// 可编辑');
        await wait(async () => (await editor.innerText()).includes('可编辑'), '打开真实文件进行编辑');
        await page.keyboard.press('Control+z');
        await wait(async () => !(await editor.innerText()).includes('可编辑'), '撤销临时输入');
      } else {
        assert.match(await page.locator('.tab.active').first().innerText(), /远程只读/);
      }
      const gone = frame.locator('#timeline .change').filter({ hasText: 'gone.ts' });
      await gone.locator('.review-file').click();
      await page.locator('.tab.active').filter({ hasText: /gone\.ts.*文件不存在/ }).first().waitFor();
      await right.waitFor();
      await left.waitFor();
      await sleep(500);
      assert.ok((await right.boundingBox()).x > (await left.boundingBox()).x + 60);
      for (const side of [left, right]) assert.equal((await side.innerText()).trim(), '', '缺失文件须留空');
      assert.equal(await gone.locator('pre').isVisible(), false);
      await page.screenshot({ path: path('文件不存在'), scale: 'css' });
      await gone.locator('.open-file').click();
      await page.locator('.monaco-diff-editor:visible').first().waitFor({ state: 'hidden' });
      await page.locator('.tab.active').filter({ hasText: /gone\.ts.*文件不存在/ }).first().waitFor();
      assert.equal((await editor.innerText()).trim(), '');
      console.log(mode, scenario, '双击不触发对比、阅览按钮、打开文件和缺失文件空白页通过');
      return;
    }
    if (scenario === 'busy') {
      await frame.locator('#timeline').getByText('常驻服务正在工作', { exact: true }).waitFor();
      assert.equal(await frame.locator('#settingsNote').isVisible(), false);
      await frame.locator('#add').click();
      await frame.locator('#addMenu').waitFor();
      assert.equal(await frame.locator('#addMain > button').count(), 5);
      await frame.locator('#add').click();
      await frame.locator('#mode').click();
      await frame.locator('#options').waitFor();
      assert.equal(await frame.locator('#options [data-access]:visible').count(), 3);
      await frame.locator('#mode').click();
      writeFileSync(join(root, 'menu-checked'), '');
    }
    await wait(async () => (await frame.locator('#info dd').allTextContents()).includes(version), '正确的常驻服务版本');
    if (scenario === 'busy') await frame.locator('#timeline').getByText('原任务正常完成', { exact: true }).waitFor();
    await wait(async () => (await frame.locator('#model').innerText()).includes('GPT-6.3 Astra'), '模型目录');
    assert.ok((await frame.locator('#connection').innerText()).includes(mode === 'ssh' ? 'SSH' : 'WSL'));
    const model = frame.locator('#model');
    const access = frame.locator('#mode');
    if (scenario === 'fresh') assert.equal(await access.innerText(), '帮我批准');
    await access.click();
    await frame.locator('#options').waitFor();
    assert.equal(await frame.locator('#options [data-access]:visible:enabled').count(), 3);
    if (scenario === 'fresh') assert.equal(await frame.locator('#options [data-access=full]').getAttribute('aria-pressed'), 'false');
    await access.click();
    // 文件只放在 WSL/SSH 的执行目录。Windows 映射目录为空，避免搜索误用本机路径。
    await frame.locator('#add').click();
    await frame.locator('#addMenu').waitFor();
    await frame.locator('#addSketch').hover();
    await frame.locator('body').screenshot({ path: join(shots, 'VSCode-' + mode.toUpperCase() + '-添加.png') });
    await frame.locator('#fileSearch').fill('菜单检查');
    await frame.locator('#fileResults .add-row').filter({ hasText: '菜单检查.txt' }).first().click();
    await frame.locator('#attachments').getByText('菜单检查.txt').waitFor();
    await frame.locator('#add').click();
    await frame.locator('#addFile').click();
    await frame.locator('#fileResults .add-row').filter({ hasText: '截图' }).first().click();
    await frame.locator('#fileDone').click();
    await frame.locator('#attachments').getByText('截图').waitFor();
    await frame.locator('#add').click();
    await frame.locator('#addSketch').click();
    const canvas = frame.locator('#sketch');
    await canvas.waitFor();
    const bounds = await canvas.boundingBox();
    await page.mouse.move(bounds.x + 22, bounds.y + 20);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 94, bounds.y + 52, { steps: 15 });
    await page.mouse.up();
    await frame.locator('#saveSketch').click();
    await frame.locator('#attachments').getByText('草图').waitFor();
    console.log('已通过添加菜单附加执行端文件、文件夹和手绘草图');
    const setAccess = async (id, label) => {
      await access.click();
      await frame.locator('#options [data-access=' + id + ']').click();
      await wait(async () => (await access.innerText()) === label, '设置为' + label);
    };
    await model.click();
    await frame.locator('#effort').waitFor();
    await wait(async () => (await frame.locator('#effortDots i').count()) === 6, '模型弹窗的六档强度');
    await frame.locator('#effort').press('End');
    await frame.locator('#effort').press('ArrowLeft');
    assert.equal(await frame.locator('#effortLabel').innerText(), 'Max');
    if (mode === 'ssh') {
      await frame.locator('#speed').click();
      await frame.locator('#modelRows button').filter({ hasText: '快速' }).first().click();
    }
    // 浮层位于模型按钮上方，覆盖部分输入框。再次点击触发按钮收起浮层。
    await model.click();
    await frame.locator('#modelMenu').waitFor({ state: 'hidden' });
    await frame.locator('#prompt').fill('查看 WSL 和 SSH 的四张测试图片');
    await frame.locator('#send').click();
    const replyPictures = frame.locator('#timeline .assistant .picture-thumbnail');
    await replyPictures.nth(3).waitFor({ timeout: 20000 });
    const sizes = await replyPictures.locator('img').evaluateAll(imgs => imgs.map(i => i.naturalWidth));
    assert.ok(sizes.length === 4 && sizes.every(n => n > 0));
    await wait(() => model.isEnabled(), '模型重新可用');
    await model.click();
    await frame.locator('#effort').waitFor();
    assert.equal(await frame.locator('#effortLabel').innerText(), 'Max');
    console.log('VS Code 实际 Webview 已显示 Max 和图片宽度', sizes);
    // 仅截取扩展自身区域，不记录系统桌面、其他 VS Code 窗口或个人工作区。
    const save = name => frame.locator('body').screenshot({ path: join(shots, 'VSCode-' + mode.toUpperCase() + '-' + name + '.png') });
    await model.click();
    await frame.locator('#modelMenu').waitFor({ state: 'hidden' });
    const downloads = join(root, 'downloads');
    mkdirSync(downloads);
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    const analysis = frame.locator('#timeline .progress').filter({ hasText: '查看图片' });
    if (await analysis.getAttribute('open') === null) await analysis.locator(':scope > summary').click();
    await analysis.locator('.image-step .picture-thumbnail').click();
    await frame.locator('#pictureViewer').waitFor();
    await frame.locator('#downloadPicture').click();
    const savedPicture = join(downloads, '共享-本地WSL.png');
    await wait(() => existsSync(savedPicture) && readFileSync(savedPicture).length > 0, '保存到 Windows 本机');
    assert.deepEqual(readFileSync(savedPicture), readFileSync(join(root, 'picture-expected.png')));
    console.log('Windows VS Code 从 WSL 工具记录打开图片并下载，字节与执行端原图一致');
    await cdp.detach();
    await frame.locator('#closePicture').click();
    await access.click();
    await frame.locator('#options').waitFor();
    await save('审批方式');
    await access.click();
    await setAccess('ask', '请求批准');
    const submit = async text => {
      await frame.locator('#prompt').fill(text);
      await frame.locator('#send').click();
      await frame.locator('#interrupt').waitFor();
    };
    await submit('检查跨会话的审批和推理强度');
    const earlier = frame.locator('#timeline .history-turn').last();
    await earlier.locator(':scope > summary').click();
    await earlier.locator('.assistant').filter({ hasText: '测试图片' }).waitFor();
    await earlier.locator(':scope > summary').click();
    assert.equal(await earlier.locator('.assistant').isVisible(), false);
    console.log('真实工作台在执行时展开和收起上一轮历史通过');
    await setAccess('auto', '帮我批准');
    await setAccess('ask', '请求批准');
    await model.click();
    await frame.locator('#effort').press('Home');
    await frame.locator('#effort').press('ArrowRight');
    await frame.locator('#effort').press('ArrowRight');
    await model.click();
    await wait(async () => (await model.innerText()).includes('高'), '运行中选择高强度');
    await frame.locator('#new').click();
    await frame.locator('#interrupt').waitFor({ state: 'hidden' });
    assert.equal(await access.innerText(), '请求批准');
    await submit('第二条会话独立运行');
    const pending = frame.locator('#otherRequest');
    await pending.waitFor();
    await pending.click();
    await frame.locator('.approval .countdown').waitFor();
    assert.ok((await frame.locator('.approval .countdown').innerText()).includes('允许本次'));
    assert.ok((await frame.locator('#activeChats').innerText()).includes('2'));
    await save('双会话审批');
    await frame.locator('#autoResult').waitFor({ timeout: 18000 });
    assert.ok((await frame.locator('#autoResult').innerText()).includes('等待超时'));
    await frame.locator('#activeChats').waitFor({ state: 'hidden' });
    await frame.locator('#history').click();
    await frame.locator('#quickList .recent').filter({ hasText: '整理第二个项目' }).click();
    await frame.locator('#timeline').getByText('第二条会话独立运行', { exact: true }).waitFor();
    await frame.locator('#timeline').getByText('第二条会话独立完成', { exact: true }).waitFor();
  } catch (error) {
    console.error('测试窗口数', browser?.contexts().flatMap(c => c.pages()).length);
    const logs = join(profile, 'logs');
    if (existsSync(logs)) for (const folder of readdirSync(logs)) {
      const log = join(logs, folder, 'main.log');
      if (existsSync(log)) console.error(readFileSync(log, 'utf8').slice(-480));
    }
    if (page) {
      console.error('工作台对话框', (await page.locator('.monaco-dialog-box:visible').allInnerTexts()).join(' ').slice(0, 180));
      for (const f of page.frames()) if (await f.locator('#effortTrack').count().catch(() => 0))
        console.error('工作台状态', (await f.locator('body').innerText()).slice(-400));
    }
    throw error;
  } finally {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await sleep(900);
    if (proc.exitCode === null) proc.kill();
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
