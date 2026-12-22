import * as vscode from 'vscode';
import { join } from 'node:path';
import { installBridge, launcher, setBridgeEnabled } from './runtime';
import { stopIdle } from './maintenance';
import { compareVersion, latestVersion } from './updates';
import { message } from './protocol';

const id = 'openai.chatgpt';
const cli = 'cliExecutable';
const config = () => vscode.workspace.getConfiguration('chatgpt');
const extension = () => vscode.extensions.getExtension(id);
const openMarket = () => vscode.commands.executeCommand('workbench.extensions.search', '@id:' + id);
const day = 24 * 3600 * 1000;

export function officialEnabled() {
  return process.platform === 'linux' && !!extension() && config().get(cli) === launcher;
}

/** 官方插件保留自己的 Webview、账号、模型与所有协议扩展。接入命令只管理用户主动选择的 CLI 路径。 */
export function registerOfficial(context: vscode.ExtensionContext, executable: () => string) {
  const state = context.globalState;
  const previous = 'official.previous.' + launcher;
  let enablingHere = false;
  async function offerReload(message: string) {
    const restart = await vscode.window.showInformationMessage(message, '重新加载窗口');
    if (restart) await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
  const repair = () => {
    if (process.platform !== 'linux' || !vscode.workspace.isTrusted)
      throw new Error('请先连接受信任的 WSL 或 SSH Linux 工程。');
    const ext = extension();
    if (!ext || !ext.packageJSON.contributes?.configuration?.properties?.['chatgpt.cliExecutable'])
      throw new Error('该版官方插件未提供 chatgpt.cliExecutable，请先检查兼容性。');
    installBridge(executable(), ext.packageJSON.version, join(__dirname, 'bridge.cjs'));
  };

  async function change(enable: boolean) {
    if (process.platform !== 'linux') throw new Error('官方界面桥接仅在 Linux 执行端启用。本地窗口请直接打开 Remote Codex。');
    if (enable && !extension()) {
      void vscode.window.showInformationMessage('请先在远端安装并启用 OpenAI 官方 Codex 插件，再运行此命令。');
      await openMarket();
      return;
    }
    const old = config().inspect<string | null>(cli)?.globalValue;
    if (!enable && old !== launcher) throw new Error('当前配置没有指向本机的常驻启动器。已保留用户设置。');
    const choice = await vscode.window.showWarningMessage(
      enable ? '让官方 Codex 界面使用远端常驻服务？' : '恢复启用前的官方 Codex CLI 设置？',
      { modal: true, detail: enable
        ? '这会将应用级 chatgpt.cliExecutable 设为 ' + launcher +
          '。官方将此设置标为开发用途。它也会影响本地和其他远端窗口，建议使用独立的 VS Code 用户数据目录。请先完成现有任务。'
        : '将恢复原来的 chatgpt.cliExecutable。常驻任务不受影响，仍可重新启用后查看。' },
      enable ? '启用常驻' : '恢复原设置');
    if (!choice) return;
    if (old !== config().inspect<string | null>(cli)?.globalValue) throw new Error('设置已被另一窗口修改，请重试。');
    if (enable) {
      repair();
      // 保存 null 和没有设置这两种不同的情况。重复启用只刷新程序，不覆盖最初的备份。
      if (old !== launcher) await state.update(previous, { value: old });
      enablingHere = true;
      try { await config().update(cli, launcher, vscode.ConfigurationTarget.Global); }
      finally { enablingHere = false; }
      setBridgeEnabled(true);
    } else {
      const saved = state.get<{ value?: string | null }>(previous);
      if (!saved) throw new Error('此窗口没有原配置备份，请在最初启用常驻的远端恢复设置。');
      await config().update(cli, saved.value, vscode.ConfigurationTarget.Global);
      setBridgeEnabled(false);
      await state.update(previous, undefined);
    }
    await offerReload(enable ? '已配置官方界面常驻。请重新加载所有已打开标准 Codex 的窗口。' : '已恢复原设置。重新加载窗口后生效。');
  }

  let checking = false;
  async function check(manual = false) {
    const ext = extension();
    if (!ext) {
      if (manual) await openMarket();
      return;
    }
    const prefs = vscode.workspace.getConfiguration('remoteCodex');
    const preview = prefs.get('updateChannel') === 'prerelease';
    const channel = preview ? '预发布版' : '稳定版';
    const key = 'official.market.' + channel + '.' + process.arch;
    if (checking || (!manual && (!prefs.get('checkForUpdates') || Date.now() - state.get<number>(key, 0) < day))) return;
    checking = true;
    try {
      const installed = ext.packageJSON.version as string;
      const latest = await latestVersion(preview);
      await state.update(key, Date.now());
      if (compareVersion(latest, installed) > 0) {
        if (!manual && state.get(key + '.shown') === latest) return;
        await state.update(key + '.shown', latest);
        void vscode.window.showInformationMessage('官方 Codex ' + channel + '可更新，' + installed + ' → ' + latest +
          '。请在扩展页更新，常驻后台不会自动重启。', '查看更新').then(v => { if (v) void openMarket(); });
      } else if (manual) {
        void vscode.window.showInformationMessage('官方 Codex 已安装 ' + installed + '，市场' + channel + '为 ' + latest + '。');
      }
    } catch (e) {
      if (manual) throw e;
      console.warn('Remote Codex 检查更新失败，' + message(e));
    } finally { checking = false; }
  }

  async function refresh() {
    if (!officialEnabled()) return;
    repair();
    setBridgeEnabled(true);
    const installed = extension()!.packageJSON.version;
    const old = state.get<string>('official.installed');
    await state.update('official.installed', installed);
    if (old && old !== installed) void vscode.window.showInformationMessage(
      '官方 Codex 已更新至 ' + installed + '，启动路径已刷新。空闲后停止官方常驻服务并重新加载窗口，即可使用新版后台。');
  }

  const command = (name: string, run: () => Promise<void>) => vscode.commands.registerCommand('remoteCodex.' + name,
    () => run().catch(e => vscode.window.showErrorMessage('Remote Codex · ' + message(e))));
  const updatePaths = () => void refresh().catch(e => vscode.window.showWarningMessage('Remote Codex · ' + message(e)));
  let pointedAtBridge = process.platform === 'linux' && config().get(cli) === launcher;
  const timer = setInterval(() => void check(), 3600000);
  context.subscriptions.push(
    command('enableOfficial', () => change(true)),
    command('disableOfficial', () => change(false)),
    command('checkUpdates', () => check(true)),
    command('stopOfficial', async () => {
      if (process.platform !== 'linux') throw new Error('请在启用官方常驻的 Linux 窗口停止服务。');
      const confirmed = await vscode.window.showWarningMessage(
        '停止此用户和 CODEX_HOME 下的官方常驻服务？所有接入的窗口都会断开，请先确保其他窗口没有新任务。',
        { modal: true }, '检查并停止');
      if (!confirmed) return;
      const stopped = await stopIdle();
      void vscode.window.showInformationMessage(stopped ? '已停止旧后台。请重新加载窗口。' : '当前没有官方常驻服务。');
    }),
    vscode.extensions.onDidChange(updatePaths),
    vscode.workspace.onDidChangeConfiguration(ev => {
      if (process.platform === 'linux' && ev.affectsConfiguration('chatgpt.cliExecutable')) {
        // 用户也可能直接重置应用级 CLI 路径。撤销本窗口写过的启用标记，保留已经运行的任务。
        const current = config().get(cli) === launcher;
        if (current && !pointedAtBridge && !enablingHere && extension()?.isActive) {
          void offerReload('其他窗口已启用共用后台。此窗口的标准 Codex 可能仍占用旧会话，请等任务结束后重新加载此窗口。');
        }
        if (pointedAtBridge && !current) {
          try { setBridgeEnabled(false); }
          catch (e) { void vscode.window.showWarningMessage('未能刷新常驻状态，' + message(e)); }
        }
        pointedAtBridge = current;
        if (current) updatePaths();
      } else if (ev.affectsConfiguration('remoteCodex.executable')) updatePaths();
      if (ev.affectsConfiguration('remoteCodex.updateChannel') || ev.affectsConfiguration('remoteCodex.checkForUpdates')) void check();
    }),
    { dispose: () => clearInterval(timer) },
  );
  updatePaths();
  void check();
}
