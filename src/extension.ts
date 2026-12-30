import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { connectChatOwner, visitChat, type Visit } from './chatVisit';
import { downloadArchive, uploadArchive } from './archiveTransfer';
import { decodeChat, suggestedFileName } from './chatFile';
import { startTerminal } from './startTerminal';
import { removeLegacyLauncher } from './legacySettings';
import { legacyPage } from './history';
import { localFile, RecentEditors } from './ideContext';
import { HistoryPages } from './turnHistory';
import { Snapshots } from './snapshots';
import { DiffEditor } from './diffEditor';
import { outsideProjectImage, readProjectImage } from './images';
import { addressSource, itemPictureQuery, markdownPictureQuery, messageFileSource } from './pictureSource';
import { AddressMenu } from './addressMenu';
import { Client } from './client';
import { readLegacyUsage, type Usage } from './usage';
import { findCodex, runnable } from './executable';
import { connectTarget, loadItemPicture, resolveTarget, resolveWorkspaceTarget, localWSLPath, type Target, type Preferences } from './target';
import { archiveLimit, chatFileLimit, idleForUpgrade, message, needsServiceUpgrade, validAction, validQuery, type Answer, type Query, type State } from './protocol';
import { fileUri, sameProject, windowProject } from './workspace';

type Preview = Extract<Answer, { type: 'preview' }>;
type HistoryQuery = Extract<Query, { type: 'turnHistory' | 'entryHistory' }>;
const archiveFilters = { 'Remote Codex 完整聊天': ['rcchat'] };
const chatFilters = { ...archiveFilters, Markdown: ['md', 'markdown'], JSON: ['json'] };

function preferences(): Preferences {
  const config = vscode.workspace.getConfiguration('remoteCodex');
  const remote = vscode.env.remoteName;
  return {
    executable: config.get<string>('executable')?.trim(),
    bundled: vscode.extensions.getExtension('openai.chatgpt')?.extensionPath,
    analytics: vscode.env.isTelemetryEnabled,
    backend: config.get('localBackend'),
    distribution: config.get('wslDistribution'),
    // 远程宿主已经位于工程所在主机，禁止继续套用本地映射造成二次跳转。
    mappings: remote ? [] : config.get('projectMappings'),
    sshConfig: config.get('sshConfigFile'),
  };
}
function executable() {
  const { executable: setting, bundled } = preferences();
  return findCodex({ setting, bundled, bundleDir: __dirname });
}

function html(webview: vscode.Webview, media: vscode.Uri) {
  const nonce = randomBytes(16).toString('hex');
  const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
  return readFileSync(join(media.fsPath, 'index.html'), 'utf8')
    .replaceAll('{{source}}', webview.cspSource)
    .replaceAll('{{nonce}}', nonce)
    .replace('{{css}}', asset('workbench.css'))
    .replace('{{js}}', asset('chat.js'));
}

class Workbench {
  private readonly diff: DiffEditor;
  private readonly addresses = new AddressMenu();
  private readonly editors = new RecentEditors();
  private catalog = false;
  private panel?: vscode.WebviewPanel;
  private view?: vscode.WebviewView;
  private homeClient?: Client;
  private homeTarget?: Target;
  private homeState?: State;
  private visit?: Visit;
  private navigating = false;
  private get client() { return this.visit?.client ?? this.homeClient; }
  private get target() { return this.visit?.target ?? this.homeTarget; }
  private get state() { return this.visit?.state ?? this.homeState; }

  private terminalStart?: AbortController;
  private get canStartInTerminal() {
    return !!this.error && !!this.homeTarget && !this.visit && !this.state?.ready && vscode.workspace.isTrusted;
  }
  private scopeId?: string;
  private scopeKey?: string;
  private file?: vscode.Uri;
  private binding = 0;
  private error = '';
  private upgrading = false;
  private connection = 0;
  private generation = 0;
  private usageRequest?: Promise<Usage>;
  private incoming?: string;
  private readonly previews = new Map<string, Pick<Preview, 'cwd' | 'workspace'>>();
  // 工程浏览器属于各个 Webview。对比文件和解析图片必须使用请求窗口最后看过的那一页。
  private previewPages = new WeakMap<vscode.Webview, Preview>();
  private historyPages = new WeakMap<vscode.Webview, HistoryPages>();
  private readonly recentReads = new WeakMap<vscode.Webview, number>();
  private readonly snapshots = new WeakMap<vscode.Webview, Snapshots>();
  private lastPresence = '';
  private readonly bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 40);

  constructor(private context: vscode.ExtensionContext) {
    this.diff = new DiffEditor(context);
    this.editors.remember(vscode.window.activeTextEditor);
    const initial = vscode.window.activeTextEditor?.document.uri;
    this.file = fileUri(initial) ? initial : this.openFileTab();
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refreshProject()),
      vscode.window.onDidChangeActiveTextEditor(editor => {
        this.editors.remember(editor);
        const file = editor?.document.uri;
        if (!fileUri(file)) return;
        const previous = this.file;
        this.file = file;
        if (!vscode.workspace.workspaceFile && !vscode.workspace.workspaceFolders?.length &&
          (!previous || dirname(previous.fsPath) !== dirname(file.fsPath))) this.refreshProject();
      }),
      vscode.window.tabGroups.onDidChangeTabs(({ closed }) => {
        if (!this.file || vscode.workspace.workspaceFile || vscode.workspace.workspaceFolders?.length ||
          !closed.some(tab => this.tabFile(tab)?.toString() === this.file?.toString())) return;
        this.file = this.openFileTab();
        this.refreshProject();
      }),
    );
    context.subscriptions.push(vscode.window.registerWebviewViewProvider('remoteCodex.chat', {
      resolveWebviewView: async view => {
        this.view = view;
        const webview = view.webview;
        this.configure(webview);
        view.onDidChangeVisibility(() => this.visibility(view));
        view.onDidDispose(() => {
          this.snapshots.get(webview)?.clear();
          if (this.view === view) this.view = undefined;
          if (!this.panel) { this.binding++; this.disconnect(); }
          else this.reportPresence();
        });
        await this.bindProject();
      },
    }, { webviewOptions: { retainContextWhenHidden: true } }));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('remoteCodex')) { this.reportPresence(); this.update(); }
    }));
    this.bar.command = 'remoteCodex.open';
    this.bar.tooltip = '打开 Remote Codex 常驻工作台';
    this.update();
    this.updateBarVisibility();
  }

  private tabFile(tab?: vscode.Tab) {
    return (tab?.input as { uri?: vscode.Uri } | undefined)?.uri;
  }

  private openFileTab() {
    const active = this.tabFile(vscode.window.tabGroups.activeTabGroup.activeTab);
    return fileUri(active) ? active : vscode.window.tabGroups.all.flatMap(group => group.tabs)
      .map(tab => this.tabFile(tab)).find(fileUri);
  }

  private windowProject() {
    return windowProject(vscode.workspace.workspaceFolders, vscode.workspace.workspaceFile, vscode.workspace.name, this.file);
  }

  private updateBarVisibility() {
    if (vscode.workspace.workspaceFile || this.windowProject()) this.bar.show();
    else this.bar.hide();
  }

  private refreshProject() {
    this.updateBarVisibility();
    if (this.panel || this.view) void this.bindProject().catch(e => {
      this.error = message(e);
      this.update();
    });
  }

  private visibility(view: vscode.WebviewView | vscode.WebviewPanel) {
    this.reportPresence();
    if (!view.visible) return this.snapshots.get(view.webview)?.clear();
    this.update();
    this.refreshHistory();
  }

  /** 切回工作台时重新读取已落盘的轮次。绑定原线程，避免迟到的刷新切换正在看的会话。 */
  private refreshHistory() {
    const state = this.state;
    if (!state?.ready || !state.historySnapshot || !state.threadId) return;
    void this.client?.send({ type: 'refreshHistory', threadId: state.threadId }).catch(() => {
      // 临时读取失败仍保留上次快照，用户可从历史列表重新打开。
    });
  }

  /** 宿主的连接可在收起侧栏后继续存在。只有已初始化并且在屏幕上可见的聊天视图才算在线。
   *  同一窗口中的侧栏和编辑器共用连接，关闭其中一个时不能提前结算另一个面板里的审批。
   */
  private reportPresence(away = false) {
    const client = this.client;
    if (!client || !this.state?.supportsSettings) return;
    const visible = !away && [this.view, this.panel].some(v => v?.visible && this.snapshots.has(v.webview));
    const config = vscode.workspace.getConfiguration('remoteCodex');
    const seconds = config.get<number>('approvalTimeoutSeconds');
    const timeoutSeconds = Number.isInteger(seconds) && seconds! >= 1 && seconds! <= 3600 ? seconds! : 10;
    const approvalMode = !this.visit && config.get('approvalMode') === 'automatic' ? 'automatic' : 'manual';
    // 旧服务无法等待人工批准。升级前宁可拒绝一次，也不能在人工模式下自动授权。
    const decision = approvalMode === 'automatic' && config.get('defaultApproval') === 'accept' ? 'accept' : 'decline';
    const autoSelectMode = config.get('approvalAutoSelectMode') === 'model' ? 'model' : 'first';
    // 有任务运行时旧服务暂不能升级，避免首项模式在旧服务上意外请求模型。
    const autoSelect = config.get('approvalAutoSelect', true) && (autoSelectMode === 'model' || !!this.state.supportsFirstChoice);
    const key = JSON.stringify([visible, timeoutSeconds, decision, autoSelect, autoSelectMode, approvalMode]);
    if (this.lastPresence === key) return;
    this.lastPresence = key;
    void client.send({ type: 'presence', visible, timeoutSeconds, decision, autoSelect, autoSelectMode, approvalMode }).catch(() => {
      if (client === this.client) this.lastPresence = '';
    });
  }

  private autoContext() {
    const setting = vscode.workspace.getConfiguration('remoteCodex').get<string>('ideContext', 'project');
    return !this.visit && this.state?.supportsSessionSettings && vscode.workspace.isTrusted
      && (setting === 'includeMapped' || setting === 'project' && !this.mapped);
  }

  private get mapped() {
    return !!this.target && (this.target.mappedWorkspace || this.target.kind !== 'native' && !this.target.convert);
  }

  private editorRoots(state = this.state) {
    const target = this.target;
    if (!target || this.visit) return [];
    return target.localRoots?.map((local, index) => ({
      local, execution: state?.workspace?.roots[index] ?? target.workspace!.roots[index],
    })) ?? [{ local: target.local, execution: state?.cwd ?? target.folder }];
  }

  private update() {
    const state = this.state;
    const pending = state?.running?.find(t => t.pending)?.pending;
    const status = pending === 'question' || state?.approvals.some(a => a.questions) ? '待回答'
      : pending || state?.approvals.length ? '待审批' : state?.running?.length ? state.running.length + ' 个执行中' : state?.turnId ? '执行中'
      : state?.ready ? '已连接' : '';
    const text = '$(remote) Remote Codex' + (status ? ' · ' + status : '');
    if (this.bar.text !== text) this.bar.text = text;
    const warn = !!(pending || state?.approvals.length);
    if (!!this.bar.backgroundColor !== warn)
      this.bar.backgroundColor = warn ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    if (!this.view?.visible && !this.panel?.visible) return;
    const remote = this.target?.kind === 'ssh' ? 'local-ssh' : this.target?.kind === 'wsl' ? 'local-wsl'
      : vscode.env.remoteName ?? (process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux');
    const data = {
      type: 'snapshot', state, error: this.error, remote, upgrading: this.upgrading, mapped: this.mapped,
      // 升级针对整个工程。与实际发起交接使用同一套能力和后台模式判断。
      needsUpgrade: state?.ready && needsServiceUpgrade(state, this.mapped),
      folder: state?.cwd ?? this.target?.folder, hostPid: process.pid,
      projectKey: JSON.stringify([remote, this.target?.host, this.target?.distribution,
        this.target?.workspace?.id ?? this.target?.local, this.target?.workspace?.id ?? this.target?.folder]),
      visiting: !!this.visit,
      homeChatTransfer: this.homeState?.supportsChatArchive,
      homeThreadDelete: this.homeState?.supportsThreadDelete,
      windowKey: JSON.stringify([this.homeTarget?.kind, this.homeTarget?.host, this.homeTarget?.distribution,
        this.homeTarget?.workspace?.id ?? this.homeTarget?.local, this.homeTarget?.folder]),
      homeRunning: this.visit ? this.homeState?.running : undefined,
      homeRename: this.visit ? this.homeState?.lastRename : undefined,
      projectName: this.target?.workspace?.name ?? (this.visit ? basename(this.visit.state.cwd) : vscode.workspace.workspaceFile ? vscode.workspace.name : undefined),
      targetHost: this.target?.host || state?.executionHost || this.target?.distribution || hostname(),
      canStartInTerminal: this.canStartInTerminal,
      terminalStarting: !!this.terminalStart,
      interaction: !state?.supportsSessionSettings ? '旧版服务' : state.automaticApprovals
        ? '工作台自动处理' : '人工确认',
      ideContext: this.autoContext() ? this.target?.workspace ? '当前工作区' : '当前目录' : '关闭',
    };
    if (this.view?.visible) void this.snapshots.get(this.view.webview)?.send(data);
    if (this.panel?.visible) void this.snapshots.get(this.panel.webview)?.send({ ...data, catalog: this.catalog });
  }

  /** 右侧栏和编辑器复用同一套页面和客户端。查询结果只返回发出请求的那一个视图。 */
  private configure(webview: vscode.Webview) {
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    webview.onDidReceiveMessage(data => void this.receive(data, webview).catch(e =>
      webview.postMessage({ type: 'failure', message: message(e) })));
    webview.html = html(webview, media);
  }

  async open(reconnect = false) {
    if (this.view) {
      this.view.show(false);
      if (reconnect || !this.client && !this.terminalStart) await this.bindProject(true);
      return;
    }
    // 旧版 VS Code 尚无辅助侧栏贡献点时，保留可独立打开的编辑器工作台。
    try {
      await vscode.commands.executeCommand('remoteCodex.chat.focus');
    } catch { await this.openEditor(); }
  }

  async projects() {
    this.catalog = true;
    await this.openEditor();
    this.update();
  }

  async openEditor() {
    if (this.panel) { this.panel.reveal(); return; }
    const panel = vscode.window.createWebviewPanel('remoteCodex.workbench', 'Remote Codex',
      vscode.ViewColumn.Active, { retainContextWhenHidden: true });
    this.panel = panel;
    const webview = panel.webview;
    panel.onDidChangeViewState(() => this.visibility(panel));
    panel.onDidDispose(() => {
      this.snapshots.get(webview)?.clear();
      this.panel = undefined;
      this.catalog = false;
      if (!this.view) { this.binding++; this.disconnect(); }
      else this.reportPresence();
    });
    this.configure(webview);
    await this.bindProject();
  }

  private async bindProject(force = false) {
    const project = this.windowProject();
    const id = project?.workspace?.id ?? project?.folder;
    const key = JSON.stringify(project?.workspace ?? project?.folder);
    // 同一窗口再打开侧栏或编辑器时，复用已有的启动和连接。
    if (!force && key === this.scopeKey && (this.terminalStart || this.client)) return this.update();
    const binding = ++this.binding;
    if (key !== this.scopeKey) {
      this.scopeKey = key;
      if (id !== this.scopeId) { this.scopeId = id; this.homeTarget = undefined; }
      // 等待新目标解析期间，旧目录的会话不得再接收消息。
      this.disconnect();
    }
    let target: Target;
    try {
      target = await this.resolveProject(project);
    } catch (e) {
      if (binding !== this.binding) return;
      this.homeTarget = undefined;
      this.disconnect();
      this.error = message(e);
      this.update();
      return;
    }
    if (binding !== this.binding) return;
    await this.context.workspaceState.update('folder', project?.workspace?.id ?? project?.folder);
    if (binding !== this.binding) return;
    this.homeTarget = target;
    await this.attach();
  }

  private resolveProject(project = this.windowProject()) {
    if (!vscode.workspace.isTrusted) throw new Error('请先信任当前工作区或目录。');
    if (!project) throw new Error(vscode.workspace.workspaceFile ? '请先向当前工作区添加文件夹。'
      : '请先打开本地、WSL 或 SSH 的目录或文件。');
    const settings = preferences();
    return project.workspace ? resolveWorkspaceTarget(project.workspace, settings) : resolveTarget(project.folder, settings);
  }

  private clearView() {
    this.generation++;
    this.lastPresence = '';
    this.usageRequest = undefined;
    this.previews.clear();
    this.previewPages = new WeakMap();
    this.historyPages = new WeakMap();
    this.error = '';
  }

  private disconnect(upgrading = false) {
    this.terminalStart?.abort();
    this.terminalStart = undefined;
    this.connection++;
    this.clearView();
    this.visit?.client.dispose();
    this.visit = undefined;
    this.homeClient?.dispose();
    this.homeClient = undefined;
    this.homeState = undefined;
    this.upgrading = upgrading;
    this.update();
  }

  private advanceHistory(previous: State | undefined, state: State) {
    if (!state.ready || !previous || previous.threadId !== state.threadId) {
      this.historyPages = new WeakMap();
      return;
    }
    for (const view of [this.view, this.panel]) {
      if (view) this.historyPages.get(view.webview)?.advance(previous.tasks, state.tasks);
    }
  }

  private async attach(options: { upgradePid?: number; failed?: string; fromTerminal?: boolean } = {}): Promise<void> {
    const { upgradePid, failed } = options;
    this.disconnect(!!upgradePid && !failed);
    const connection = this.connection;
    const target = this.target!;
    // 仅处理远程冷启动失败。就绪后断开、主动停服、升级和终端重连都不能再次拉起服务。
    let recover = !upgradePid && !options.fromTerminal && (target.kind !== 'native' || !!vscode.env.remoteName);
    const disconnected = (reason: string) => {
      if (connection !== this.connection) return;
      this.homeClient = undefined;
      this.homeState = undefined;
      if (this.visit) return;
      this.upgrading = false;
      this.error = reason;
      if (recover && this.canStartInTerminal && reason !== '常驻服务已停止') {
        recover = false;
        void this.startInTerminal(target);
      } else this.update();
    };
    // 没有能力标志的老服务仍然可能在运行。让它完成任务和审批，收到空闲快照后再切换。
    // 每次连接只尝试一次，避免旧 SSH 中转不认识升级参数时循环重连。
    let attempted = upgradePid;
    const accept = (state: State) => {
      if (connection !== this.connection) return;
      if (state.ready) recover = false;
      if (state.lastDeleted && this.homeState?.lastDeleted !== state.lastDeleted) this.chatDeleted(state.lastDeleted);
      if (this.visit) {
        const previous = this.homeState;
        this.homeState = state;
        if (JSON.stringify(previous?.running) !== JSON.stringify(state.running) ||
            previous?.lastRename?.id !== state.lastRename?.id || previous?.lastRename?.title !== state.lastRename?.title)
          this.update();
        return;
      }
      this.advanceHistory(this.homeState, state);
      this.homeState = state;
      if (state.ready) {
        this.upgrading = false;
        if (needsServiceUpgrade(state, this.mapped) && idleForUpgrade(state)) {
          if (!attempted) {
            // WSL/SSH 会先收到第一份快照，再返回客户端。两者齐备才可发起交接。
            if (this.client) void this.attach({ upgradePid: state.pid });
            return;
          }
          this.error = failed || '仍连接到旧版常驻服务，请确认执行端也已更新 Remote Codex，再重新连接。';
        } else {
          attempted = undefined;
          this.error = '';
        }
      }
      this.reportPresence();
      this.update();
      this.loadIncoming();
    };
    try {
      const client = await connectTarget(target, accept,
        () => disconnected(this.homeState?.notice || '连接已断开。请重新连接以核对任务状态。'),
        false, __dirname, failed ? undefined : upgradePid);
      if (connection !== this.connection) client.dispose();
      else {
        this.homeClient = client;
        if (this.state) accept(this.state);
      }
    } catch (e) {
      if (connection !== this.connection) return;
      // 例如用户指定的 CLI 已经被移走。重新加入仍可用的旧服务，保留原来的设置和对话。
      if (upgradePid && !failed) return this.attach({ upgradePid, failed: '常驻服务升级未完成，' + message(e) });
      disconnected(message(e));
    }
  }

  private selectionKey(path: string) {
    const actual = realpathSync(path);
    return ['load-isolated', vscode.env.remoteName, hostname(), process.platform === 'win32' ? actual.toLowerCase() : actual].join('|');
  }

  /** 窗口工程始终是“当前工作区”。查看其他工程时只切换对话连接，不重载 VS Code。 */
  private showVisit(next?: Visit, error = '') {
    if (!this.visit && next) this.reportPresence(true);
    const previous = this.visit;
    this.visit = next;
    previous?.client.dispose();
    this.clearView();
    this.error = error;
    this.reportPresence();
    this.update();
  }

  private async openChat(threadId: string | null) {
    const home = this.homeClient;
    const target = this.homeTarget;
    if (!home || !target || !this.homeState?.ready) throw new Error('当前工作区已断开，请重新连接。');
    if (this.navigating) throw new Error('正在打开会话，请稍候。');
    this.navigating = true;
    const current = () => this.homeClient === home && this.homeState?.ready;
    try {
      if (!threadId) {
        await home.send({ type: 'switch', threadId: null });
        if (current()) this.showVisit();
        return;
      }
      const location = await home.send({ type: 'locate', threadId });
      if (!current() || location?.type !== 'locate' || location.threadId !== threadId) throw new Error('历史记录已失效。');
      if (sameProject(this.homeState, location)) {
        await home.send({ type: 'switch', threadId });
        if (current() && this.visit) this.showVisit();
        return;
      }
      if (this.visit && sameProject(this.visit.state, location)) {
        const client = this.visit.client;
        await client.send({ type: 'browse', cursor: null, find: threadId });
        if (current() && client === this.client) await client.send({ type: 'switch', threadId });
        return;
      }
      const next = await visitChat(target, location, (visit, previous) => {
        if (this.visit !== visit) return;
        if (visit.state.lastDeleted && previous.lastDeleted !== visit.state.lastDeleted) {
          this.chatDeleted(visit.state.lastDeleted);
          if (previous.threadId === visit.state.lastDeleted && !visit.state.threadId) return this.showVisit();
        }
        this.advanceHistory(previous, visit.state);
        this.reportPresence();
        this.update();
      }, visit => {
        if (this.visit === visit) this.showVisit(undefined, '会话连接已断开，已返回当前工作区。');
      });
      if (!current()) next.client.dispose();
      else this.showVisit(next);
    } finally { this.navigating = false; }
  }

  private async quickPage(webview: vscode.Webview, requestId: number, cursor: string | null, all: boolean) {
    const client = this.homeClient;
    const generation = this.generation;
    const reply = (result: object) => {
      if (generation === this.generation)
        void webview.postMessage({ type: 'chatHistory', requestId, all, ...result });
    };
    try {
      if (!client || !this.homeState?.ready) throw new Error('当前工作区已断开，请重新连接。');
      if (all && !this.homeState.supportsAllChats) throw new Error('当前服务升级后可查看全部工作区。');
      const page = await client.send({ type: 'browse', cursor, all });
      if (page?.type !== 'page' || !!page.all !== all) throw new Error('无法读取会话列表。');
      reply({ rows: page.rows, next: page.next });
    } catch (e) { reply({ error: message(e) }); }
  }

  /** 全局浏览可以跨项目，写入操作必须在原项目的受信任工作区里发生。
   *  只接受已预览的线程 ID，使用后端核验过的目录，网页不能传入任意路径。
   */
  private async openOwner(id: string) {
    const preview = this.previews.get(id);
    if (!preview) throw new Error('请先预览所选会话。');
    let cwd = preview.cwd;
    const owner = preview.workspace;
    if (owner) {
      if (!owner.file) throw new Error('请在原来的未命名工作区中加载会话。');
      cwd = owner.file;
      if (owner.windowHost && owner.windowHost !== hostname())
        throw new Error('请在原来的 VS Code 窗口中打开此工作区。');
      if (!owner.windowHost && this.target?.kind === 'wsl') cwd = await localWSLPath(this.target.distribution, cwd);
      if (!owner.windowHost && this.target?.kind === 'ssh')
        throw new Error('请在所属 SSH 主机中打开此工作区。');
    }
    // 不把 Linux 路径直接交给 Windows。远端其他工程须有同一主机上的明确映射。
    if (!owner && this.target && this.target.kind !== 'native') {
      const target = this.target;
      const mapped = target.settings.mappings?.find(m => m.remoteFolder === cwd &&
        (target.kind === 'ssh' ? m.sshHost === target.host : !m.sshHost && m.distribution === target.distribution));
      if (mapped) cwd = mapped.localFolder;
      else if (target.kind === 'wsl') cwd = await localWSLPath(target.distribution, cwd);
      else throw new Error('此 SSH 工程尚未映射。请在所属主机打开该工程，或在 projectMappings 添加对应目录。');
    }
    if (!isAbsolute(cwd) || (owner ? !/\.code-workspace$/i.test(cwd) || !statSync(cwd).isFile() : !statSync(cwd).isDirectory()))
      throw new Error('会话所属工作区或目录已不可用。');
    const key = this.selectionKey(cwd);
    await this.context.globalState.update(key, { id, expires: Date.now() + 120000 });
    try {
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(cwd), { forceNewWindow: true });
    } catch (error) {
      await this.context.globalState.update(key, undefined);
      throw error;
    }
  }

  /** 目标窗口从短期记录接收线程选择。没有收到请求时，沿用普通工程的自动恢复行为。 */
  async restore(initial = true) {
    const project = this.windowProject();
    const path = project?.workspace ? project.workspace.file : project?.folder;
    if (path) {
      let key: string | undefined;
      try { key = this.selectionKey(path); } catch { /* 已失效的路径无法接收会话。 */ }
      const request = key && this.context.globalState.get<{ id: string; expires: number }>(key);
      if (key && request) {
        await this.context.globalState.update(key, undefined);
        if (request.expires >= Date.now()) {
          this.incoming = request.id;
          await this.open();
          this.loadIncoming();
          return;
        }
      }
    }
    if (initial && project && this.context.workspaceState.get('folder') && vscode.workspace.getConfiguration('remoteCodex').get('autoOpen'))
      await this.open();
  }

  private loadIncoming() {
    const threadId = this.incoming;
    const client = this.client;
    if (!threadId || !client || !this.state?.ready) return;
    this.incoming = undefined;
    if (this.state.threadId === threadId && this.state.model && !this.state.historySnapshot) return;
    // 由目标工程重新从自己的 Codex 存储核对该线程，不会中断原会话。
    void client.send({ type: 'browse', cursor: null, find: threadId }).then(answer => {
      if (answer?.type !== 'page' || !answer.rows.some(row => row.id === threadId))
        throw new Error('目标工程中找不到所选会话。');
      return client.send({ type: 'switch', threadId });
    }).catch(e => vscode.window.showErrorMessage('无法加载所选会话。' + message(e)));
  }

  /** 旧后台不认识 usage 操作。保持原连接不动，在这个远端临时执行只读查询。
   *  请求编号用于区分同一视图的多次开关，generation 防止切换工程后显示上一连接的账号数据。
   */
  private async requestUsage(): Promise<Usage> {
    if (!this.client || !this.state?.ready || !this.target) return { type: 'usage', status: 'error' };
    if (!this.state.supportsUsage) {
      if (this.target.kind !== 'native') return { type: 'usage', status: 'cliMissing' };
      let file: string;
      try { file = executable(); }
      catch { return { type: 'usage', status: 'cliMissing' }; }
      if (!runnable(file)) return { type: 'usage', status: 'cliMissing' };
      return readLegacyUsage(file, this.target.local);
    }
    const answer = await this.client.send({ type: 'usage' });
    return answer?.type === 'usage' ? answer : { type: 'usage', status: 'error' };
  }

  /** 图片查询失败只更新对应占位符，不复用 failure，避免清空发送状态或打断审批。 */
  private async picture(data: Record<string, unknown>, view: vscode.Webview) {
    const { requestId } = data;
    const generation = this.generation;
    const client = this.client;
    const state = this.state;
    if (!Number.isSafeInteger(requestId) || !state?.ready || !client) return;
    const respond = (fields: object) => {
      if (generation === this.generation && client === this.client)
        void view.postMessage({ type: 'picture', requestId, ...fields });
    };
    try {
      if (!vscode.workspace.isTrusted) throw new Error('请先信任当前工程');
      const preview = this.previewPages.get(view);
      const timeline = this.historyState(state, view);
      const query = data.itemPicture === true ? itemPictureQuery(timeline, preview, data) :
        markdownPictureQuery(timeline, preview, data);
      // 与旧服务共存时，仅同机宿主能直接访问真实文件。本地映射不能擅自读取同名副本。
      if (query.type === 'entryImage' ? !state.supportsEntryImages : !state.supportsImages && this.target?.kind !== 'native')
        throw new Error('请在空闲后重启执行端的常驻服务');
      const answer = query.type === 'entryImage' ? await loadItemPicture(this.target!, client, state, query)
        : state.supportsImages ? await client.send(query)
        : await readProjectImage(state.cwd, query.source);
      if (answer?.type !== 'image' || !/^image\/(png|jpeg|gif|webp)$/.test(answer.mime))
        throw new Error('图片格式无效');
      // 小 Buffer 可能共享 Node 内存池，只转移这一段图片实际拥有的字节。
      const bytes = Uint8Array.from(Buffer.from(answer.base64, 'base64')).buffer;
      respond({ mime: answer.mime, bytes });
    } catch (e) {
      const reason = message(e);
      if (state.supportsRecordedImages && !data.itemPicture && !data.clicked && reason === outsideProjectImage)
        return respond({ error: '工程外图片，点击查看', outside: true });
      respond({ error: /^[\u4e00-\u9fff]/.test(reason) ? reason : '文件不存在或无法读取' });
    }
  }

  private historyState(state: State, view: vscode.Webview) {
    const pages = this.historyPages.get(view);
    return pages && pages.threadId === state.threadId
      ? { ...state, tasks: pages.tasks(state.tasks) } : state;
  }

  private async readHistory(query: HistoryQuery, requestId: number, view: vscode.Webview) {
    const client = this.client;
    const state = this.state;
    if (!client || !state?.ready || !state.supportsHistoryPages) return;
    const preview = query.type === 'entryHistory' && query.preview === true;
    const source = preview ? this.previewPages.get(view) : state;
    if (source?.threadId !== query.threadId) return;
    if (preview && (query.type !== 'entryHistory' || !source.tasks.some(t => t.id === query.turnId))) return;
    let pages = preview ? undefined : this.historyPages.get(view);
    if (!pages || pages.threadId !== query.threadId) {
      pages = new HistoryPages(query.threadId);
      if (!preview) this.historyPages.set(view, pages);
    }
    if (query.type === 'entryHistory') pages.track(query.turnId);
    const current = () => this.client === client && (preview ? this.previewPages.get(view) === source :
      this.historyPages.get(view) === pages && this.state?.threadId === query.threadId);
    try {
      const answer = await client.send(query);
      if (!current()) return;
      if (!answer || answer.type !== query.type || answer.threadId !== query.threadId ||
          answer.type === 'entryHistory' && (query.type !== 'entryHistory' || answer.turnId !== query.turnId))
        throw new Error('未能读取这页记录，请重试。');
      pages.add(answer, preview ? source.tasks : this.state!.tasks);
      if (preview) source.tasks = pages.tasks(source.tasks);
      void view.postMessage({ ...answer, requestId, preview });
    } catch (error) {
      if (current()) void view.postMessage({ type: query.type, requestId, preview,
        threadId: query.threadId, turnId: query.type === 'entryHistory' ? query.turnId : undefined, error: message(error) });
    }
  }

  private chatDeleted(threadId: string) {
    this.previews.delete(threadId);
    for (const view of [this.view, this.panel]) {
      if (!view) continue;
      const webview = view.webview;
      if (this.previewPages.get(webview)?.threadId === threadId) this.previewPages.delete(webview);
      void webview.postMessage({ type: 'chatDeleted', threadId });
    }
  }

  private async deleteChat(threadId: string, fromHistory: boolean) {
    const client = fromHistory ? this.homeClient : this.client;
    const state = fromHistory ? this.homeState : this.state;
    const target = fromHistory ? this.homeTarget : this.target;
    const generation = this.generation;
    const current = () => generation === this.generation && vscode.workspace.isTrusted && !this.navigating;
    if (!client || !target || !state?.ready || !state.supportsThreadDelete || !current())
      throw new Error('请等待常驻服务就绪后再删除。');
    if (state.running?.some(row => row.id === threadId))
      throw new Error('聊天仍在执行或等待确认，请先停止任务或等待完成。');
    // 显示执行端核验过的标题和工程，不使用网页传来的文案或路径。
    const location = await client.send({ type: 'locate', threadId });
    if (!current() || location?.type !== 'locate' || location.threadId !== threadId)
      throw new Error('历史记录已失效，请刷新后重试。');
    const name = location.title?.replace(/\s+/g, ' ').trim() || '未命名会话';
    const detail = [name, location.workspace?.file ?? location.cwd, threadId, '',
      '聊天记录和对应的草稿将被永久删除，无法撤销。工程文件会保留。'].join('\n');
    const choice = await vscode.window.showWarningMessage('永久删除这条聊天？', { modal: true, detail }, '删除');
    if (choice !== '删除' || !current()) return;
    if (sameProject(state, location)) {
      await client.send({ type: 'deleteChat', threadId });
    } else {
      // 删除和发送必须在所属工程的同一队列中互斥。临时连接不切换任何窗口正在查看的会话。
      const owner = await connectChatOwner(target, location);
      try {
        if (!current()) return;
        if (!owner.state.supportsThreadDelete) throw new Error('请等所属工作区的常驻服务升级后再删除。');
        await owner.client.send({ type: 'deleteChat', threadId });
        if (current()) this.chatDeleted(threadId);
      } finally { owner.client.dispose(); }
    }
    vscode.window.setStatusBarMessage('已删除聊天 · ' + name, 4000);
  }

  /** 文件路径只来自 VS Code 原生对话框。网页不能指定导入正文、目标工程或写入位置。 */
  private async exportChat(threadId: string, fromHistory: boolean) {
    const home = fromHistory && threadId !== this.state?.threadId &&
      !this.state?.running?.some(row => row.id === threadId);
    const client = home ? this.homeClient : this.client;
    const state = home ? this.homeState : this.state;
    const generation = this.generation;
    const current = () => generation === this.generation && vscode.workspace.isTrusted &&
      client === (home ? this.homeClient : this.client);
    if (!client || !current() || !state?.ready || !state.supportsChatArchive)
      throw new Error('请等待常驻服务更新就绪后再导出。');
    const location = await client.send({ type: 'locate', threadId });
    if (location?.type !== 'locate' || location.threadId !== threadId) throw new Error('无法读取所选聊天。');
    if (!current()) return;
    const file = await vscode.window.showSaveDialog({ title: '导出完整聊天记录（含命令输出、补丁和图片）',
      saveLabel: '导出', filters: archiveFilters,
      defaultUri: vscode.Uri.file(join(homedir(), suggestedFileName(location.title ?? '未命名会话'))) });
    if (!file || !current()) return;
    if (!/\.rcchat$/i.test(file.path)) throw new Error('请使用 .rcchat 文件名保存完整聊天。');
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '正在导出聊天记录和图片…' }, async () => {
      const collect = async (external?: string[]) => {
        const result = await client.send({ type: 'exportArchive', threadId, external });
        if (result?.type !== 'exportArchive' || result.threadId !== threadId) throw new Error('无法读取所选聊天。');
        return result;
      };
      let answer = await collect();
      if (!current()) return;
      if (answer.external.length) {
        const choice = await vscode.window.showWarningMessage('是否包含回复中引用的工程外图片？', {
          modal: true, detail: answer.external.join('\n'),
        }, '包含这些图片', '跳过这些图片');
        if (!choice || !current()) return;
        if (choice === '包含这些图片') answer = await collect(answer.external);
      }
      if (!current()) return;
      if (answer.missing && !await vscode.window.showWarningMessage(
        '有 ' + answer.missing + ' 处图片无法保存。', { modal: true, detail: '原图可能已删除、格式不支持或是外部网址。导入后这些位置会标为缺图。' },
        '仍然导出')) return;
      const bytes = await downloadArchive(client, answer);
      if (!current()) return;
      await vscode.workspace.fs.writeFile(file, bytes);
      vscode.window.setStatusBarMessage('已导出聊天记录 · ' + file.fsPath, 5000);
    });
  }

  private async importChat(webview: vscode.Webview) {
    // 即使正在查看其他工程，也只在窗口所属工作区新建会话。
    const client = this.homeClient;
    const generation = this.generation;
    const current = () => client === this.homeClient && generation === this.generation &&
      this.homeState?.ready === true && vscode.workspace.isTrusted;
    if (!client || !current() || !this.homeState?.supportsChatArchive || this.navigating)
      throw new Error('请等待当前工作区的常驻服务就绪后再导入。');
    const file = (await vscode.window.showOpenDialog({ title: '导入聊天到当前工作区', openLabel: '导入为新聊天',
      canSelectMany: false, canSelectFolders: false, filters: chatFilters }))?.[0];
    if (!file || !current()) return;
    const info = await vscode.workspace.fs.stat(file);
    const archive = /\.rcchat$/i.test(file.path);
    if (!(info.type & vscode.FileType.File) || info.size > (archive ? archiveLimit : chatFileLimit))
      throw new Error('请选择聊天记录文件（.rcchat 最大 256 MiB，旧版 Markdown 或 JSON 最大 4 MiB）。');
    const bytes = await vscode.workspace.fs.readFile(file);
    if (!current() || this.navigating) throw new Error('工作区已切换，请重新导入。');
    this.navigating = true;
    try {
      if (archive) await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
        title: '正在导入聊天记录和图片…' }, () => uploadArchive(client, bytes, current));
      else await client.send({ type: 'importChat', chat: decodeChat(bytes, file.path) });
      if (!current()) return;
      if (this.visit) this.showVisit();
      void webview.postMessage({ type: 'switched' });
      vscode.window.setStatusBarMessage('已导入新聊天 · ' + basename(file.path), 5000);
    } finally { this.navigating = false; }
  }

  private async receive(data: unknown, webview: vscode.Webview) {
    if (validAction(data) && data.type === 'deleteChat') {
      try { await this.deleteChat(data.threadId, 'fromHistory' in data && data.fromHistory === true); }
      catch (error) { void vscode.window.showErrorMessage('Remote Codex · ' + message(error)); }
      return;
    }
    if (data === 'importChat' || validQuery(data) && data.type === 'exportChat') {
      try {
        if (data === 'importChat') await this.importChat(webview);
        else await this.exportChat(data.threadId, 'fromHistory' in data && data.fromHistory === true);
      } catch (e) { void vscode.window.showErrorMessage('Remote Codex · ' + message(e)); }
      return;
    }
    if (data && typeof data === 'object' && 'type' in data) {
      if (data.type === 'openAddress' || data.type === 'openMessageFile' || data.type === 'copyMessagePath') {
        const target = this.target;
        const state = this.state;
        const preview = this.previewPages.get(webview);
        if (!target || !state?.ready || !vscode.workspace.isTrusted) return;
        const request = data as Record<string, unknown>;
        const timeline = this.historyState(state, webview);
        const current = () => this.target === target && vscode.workspace.isTrusted &&
          this.state?.threadId === state.threadId && (!request.preview || this.previewPages.get(webview) === preview);
        if (data.type === 'openAddress')
          return this.addresses.open(target, addressSource(timeline, preview, request), current, request.forward === true);
        const { path, line, column } = messageFileSource(timeline, preview, request,
          target.kind === 'native' && process.platform === 'win32');
        if (data.type === 'copyMessagePath') {
          await vscode.env.clipboard.writeText(path);
          vscode.window.setStatusBarMessage('已复制文件路径', 2000);
          return;
        }
        // 手工映射的两个目录没有同步保证，不能用执行端路径打开本机的同名文件。
        if (this.mapped) throw new Error('请复制路径并在执行端打开文件：' + path);
        const local = target.kind === 'wsl' ? await localWSLPath(target.distribution, path) : path;
        const uri = vscode.Uri.file(local);
        const regular = await vscode.workspace.fs.stat(uri).then(info => info.type & vscode.FileType.File, () => false);
        if (!current()) return;
        if (!regular) throw new Error('文件不存在或无法读取：' + path);
        const position = line && column ? new vscode.Position(line - 1, column - 1) : undefined;
        const selection = position && new vscode.Range(position, position);
        return vscode.commands.executeCommand('vscode.open', uri, { preview: false, selection });
      }
      if (data.type === 'openElicitation' && 'token' in data) {
        // 地址取自仍有效的请求，绝不把网页提供的字符串当成外部命令或 URL。
        const url = this.state?.approvals.find(a => a.token === data.token)?.form?.url;
        if (!url || !url.startsWith('https://')) throw new Error('链接已失效。');
        if (await vscode.window.showWarningMessage('打开工具提供的外部链接？', { modal: true, detail: url }, '打开')
          && this.state?.approvals.some(a => a.token === data.token && a.form?.url === url))
          await vscode.env.openExternal(vscode.Uri.parse(url, true));
        return;
      }
      if (data.type === 'picture') return this.picture(data as Record<string, unknown>, webview);
      // 网页只能引用已有的图片或文件变更，不能绕过记录核对，直接让执行端读取任意路径。
      if (data.type === 'image' || data.type === 'entryImage' || data.type === 'changeText' ||
          data.type === 'locate' || data.type === 'importChat' || data.type === 'importArchive' ||
          data.type === 'archiveChunk' || data.type === 'exportArchive') return;
    }
    if (validQuery(data) && data.type === 'usage') {
      if (!('requestId' in data) || !Number.isSafeInteger(data.requestId)) return;
      const generation = this.generation;
      this.usageRequest ??= this.requestUsage()
        .catch((): Usage => ({ type: 'usage', status: 'error' }))
        .finally(() => { if (generation === this.generation) this.usageRequest = undefined; });
      const usage = await this.usageRequest;
      if (generation === this.generation)
        void webview.postMessage({ ...usage, requestId: data.requestId });
      return;
    }
    if (data === 'editor') return this.openEditor();
    if (data === 'startInTerminal' && this.canStartInTerminal) return this.startInTerminal();
    if (data === 'permissionsHelp')
      return vscode.env.openExternal(vscode.Uri.parse('https://learn.chatgpt.com/docs/permission-modes'));
    if (data === 'settings' || data === 'approvalSettings') {
      const filter = data === 'approvalSettings' ? ' approval' : '';
      return vscode.commands.executeCommand('workbench.action.openSettings', '@ext:' + this.context.extension.id + filter);
    }
    if (data === 'context' || data === 'file') {
      const generation = this.generation;
      const thread = this.state?.threadId;
      const editor = vscode.window.activeTextEditor;
      const file = data === 'context' ? editor?.document.uri :
        (await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFolders: false, openLabel: '添加到对话' }))?.[0];
      if (!file && data === 'file') return;
      const state = this.state;
      if (!file || !state?.ready) throw new Error('请先打开工程内的文本文件或选择代码。');
      // 不能只用路径前缀检查文件。工程里的软链接可能实际指向其他项目或用户私有配置。
      const name = localFile(state.cwd, this.editorRoots(state), file);
      if (!name) throw new Error('只能附加当前工程中的文本文件。');
      const doc = await vscode.workspace.openTextDocument(file);
      const selected = data === 'context' && editor && !editor.selection.isEmpty ? editor.selection : undefined;
      const text = doc.getText(selected);
      if (!text || text.length > 24000 || text.includes('\0')) throw new Error('请选择非空文本，最多 24000 字符。大文件可改用选区。');
      const label = name + (selected ? '#' + (selected.start.line + 1) + '-' + (selected.end.line + 1) : '');
      if (generation !== this.generation || thread !== this.state?.threadId)
        throw new Error('会话已切换，未附加文件。');
      await webview.postMessage({ type: 'attachment', label, text });
      return;
    }
    if (data && typeof data === 'object' && 'type' in data && data.type === 'copy'
        && 'text' in data && typeof data.text === 'string') {
      await vscode.env.clipboard.writeText(data.text);
      return;
    }
    if (data === 'catalogOpened') { this.catalog = false; return; }
    if (data === 'ready') {
      this.historyPages.delete(webview);
      this.snapshots.get(webview)?.clear();
      this.snapshots.set(webview, new Snapshots(snapshot => webview.postMessage(snapshot)));
      this.reportPresence();
      this.refreshHistory();
      return this.update();
    }
    if (data === 'reconnect') return this.bindProject(true);
    if (validAction(data) && data.type === 'rename') {
      const requestId = 'requestId' in data ? data.requestId : undefined;
      if (!Number.isSafeInteger(requestId)) return;
      // 历史菜单由原工作区列出。跨工程查看时，当前会话和工程浏览器仍使用所在工程的连接。
      const home = 'fromHistory' in data && data.fromHistory === true && data.threadId !== this.state?.threadId;
      const client = home ? this.homeClient : this.client;
      const state = home ? this.homeState : this.state;
      let error: string | undefined;
      try {
        if (!client || !state?.ready || this.navigating) throw new Error('请在连接就绪后重试。');
        if (!state.supportsThreadRename) throw new Error('请等常驻服务升级后再重命名聊天。');
        await client.send({ type: 'rename', threadId: data.threadId, name: data.name });
      } catch (e) { error = message(e); }
      void webview.postMessage({ type: 'renameResult', requestId, threadId: data.threadId, error });
      return;
    }
    if (!this.client || !this.state?.ready) throw new Error('常驻服务尚未就绪');
    if (typeof data === 'object' && data && 'type' in data && data.type === 'openHistory' &&
        'threadId' in data && typeof data.threadId === 'string' && data.threadId && data.threadId.length <= 256) {
      await this.openChat(data.threadId);
      void webview.postMessage({ type: 'switched' });
      return;
    }
    if (typeof data === 'object' && data && 'type' in data && data.type === 'openOwner'
      && 'threadId' in data && typeof data.threadId === 'string') {
      await this.openOwner(data.threadId);
      return;
    }
    if (data && typeof data === 'object' && 'type' in data && (data.type === 'openDiff' || data.type === 'openFile')) {
      if (!this.target) throw new Error('请先打开工程。');
      return this.diff.open(this.previewPages.get(webview), this.historyState(this.state, webview), data, this.target, this.client);
    }
    if (validQuery(data)) {
      if (data.type === 'browse' && 'requestId' in data && typeof data.requestId === 'number' && Number.isSafeInteger(data.requestId))
        return this.quickPage(webview, data.requestId, data.cursor, !!data.all);
      if (data.type === 'browse' && data.all) return;
      const generation = this.generation;
      const client = this.client;
      const state = this.state;
      if (data.type === 'turnHistory' || data.type === 'entryHistory') {
        if ('requestId' in data && typeof data.requestId === 'number' && Number.isSafeInteger(data.requestId))
          await this.readHistory(data, data.requestId, webview);
        return;
      }
      if (data.type === 'files' || data.type === 'plugins' || data.type === 'apps') {
        // 目录和即时搜索各自带序号。查询超时只显示在对应分组，不改变发言按钮或审批表单。
        if (!('requestId' in data) || !Number.isSafeInteger(data.requestId) || !state.supportsAdd) return;
        const { requestId } = data;
        try {
          const answer = await client.send(data);
          if (generation === this.generation && answer?.type === data.type)
            void webview.postMessage({ ...answer, requestId });
        } catch (e) {
          if (generation === this.generation)
            void webview.postMessage({ type: data.type, requestId, error: message(e) });
        }
        return;
      }
      const legacy = !state.supportsSubmissionTime && this.target?.kind === 'native';
      // 快速列表可能与历史弹窗及其他窗口同时读取。只回送本视图最新一次快速列表的结果。
      const recent = data.type === 'browse' && 'recent' in data && data.recent === true;
      const serial = (this.recentReads.get(webview) ?? 0) + 1;
      if (recent) this.recentReads.set(webview, serial);
      const deliver = (answer: Answer | undefined) => {
        if (generation !== this.generation) return;
        if (!recent) void webview.postMessage(answer);
        else if (answer?.type === 'page' && serial === this.recentReads.get(webview))
          void webview.postMessage({ ...answer, recent: true });
      };
      if (legacy && data.type === 'browse') {
        // 跨工程读取先经旧后台验证目录，禁止网页自行指定另一个目录。两个服务的游标不能混用。
        if (data.project !== undefined && data.project !== state.cwd)
          await client.send({ type: 'browse', project: data.project, cursor: null });
        let file: string;
        try { file = executable(); }
        catch { throw new Error('旧后台需要可用的 Codex CLI 获取提交时间，请检查 remoteCodex.executable。'); }
        const page = await legacyPage(file, state.cwd, data);
        deliver(page);
        return;
      }
      // 新旧排序的分页边界不同。预览或切换前让老进程用精确 ID 登记归属，仍由它核验目录。
      if (legacy && data.type === 'preview')
        await client.send({ type: 'browse', project: data.project, find: data.threadId, cursor: null });
      const answer = await client.send(data).catch(error => {
        if (data.type !== 'models') throw error;
        if (generation === this.generation) void webview.postMessage({ type: 'models', models: [], error: '暂时无法读取模型列表' });
        return undefined;
      });
      if (!answer) return;
      if (generation !== this.generation) return;
      if (answer?.type === 'preview') {
        this.previews.set(answer.threadId, { cwd: answer.cwd, workspace: answer.workspace });
        this.previewPages.set(webview, answer);
      }
      deliver(answer);
      return;
    }
    // 停止常驻进程只能走 VS Code 原生命令和确认框，不接受网页指令。
    if (!validAction(data) || data.type === 'stop' || data.type === 'refreshTitle') throw new Error('无效的工作台操作');
    if (this.navigating) throw new Error('正在打开会话，请稍候。');
    if (data.type === 'switch' && data.threadId === null && this.visit) {
      await this.openChat(null);
      void webview.postMessage({ type: 'switched' });
      return;
    }
    const client = this.client;
    if (!this.state.supportsAdd && (data.type === 'goal' || 'plan' in data || 'attachments' in data))
      throw new Error('请在任务完成后重启工程的常驻服务，再使用添加功能。');
    if (data.type === 'approvalOption') {
      // 请求令牌限定会话与选项。扩大授权范围或保存规则时，在宿主中展示服务器原文再确认一次。
      const request = this.state.approvals.find(a => a.token === data.token);
      const option = request?.options?.[data.index];
      if (!request || !option) throw new Error('审批已处理或已失效。');
      if (option.confirm) {
        const confirmed = await vscode.window.showWarningMessage(option.label + '？',
          { modal: true, detail: [request.reason, request.detail, option.detail].filter(Boolean).join('\n') }, '确认');
        if (!confirmed) {
          void webview.postMessage({ type: 'approvalCancelled', token: data.token });
          return;
        }
        if (client !== this.client || !this.state?.approvals.some(a => a.token === data.token))
          throw new Error('审批已失效，请核对会话状态。');
      }
    }
    if (data.type === 'goal') {
      // 目标可能直接启动一轮，不能使用清空输入框的 sent 回执。
      let error: string | undefined;
      try { await client.send(data); }
      catch (e) { error = message(e); }
      if (client === this.client) void webview.postMessage({ type: 'goalResult', error });
      return;
    }
    if (data.type === 'settings' || data.type === 'workspaceAccess') {
      // 模型与审批的回执只影响相应的选择器，不应清空用户正在键入或追加的消息。
      const requestId = 'requestId' in data ? data.requestId : undefined;
      if (!Number.isSafeInteger(requestId) || !this.state.supportsSettings) throw new Error('后台不支持调整会话设置');
      let error: string | undefined;
      const threadId = data.type === 'settings' ? data.threadId : null;
      try { await client.send(data); }
      catch (e) { error = message(e); }
      if (client === this.client)
        void webview.postMessage({ type: 'settingsResult', threadId, requestId, error });
      return;
    }
    if (!this.state.supportsSubmissionTime && data.type === 'switch' && data.threadId)
      await client.send({ type: 'browse', cursor: null, find: data.threadId });
    if (client !== this.client) return;
    if (data.type === 'send' || data.type === 'steer' || data.type === 'reply') {
      // 自动注入只在宿主完成。手工映射可能是另一份源码，除非用户明确选择，否则不传递本地选区。
      data.ide = this.autoContext() ? this.editors.capture(this.state.cwd, vscode.window, this.editorRoots()) : undefined;
    }
    await client.send(data);
    if (client !== this.client) return;
    if (data.type === 'send' || data.type === 'steer') void webview?.postMessage({ type: 'sent' });
    if (data.type === 'switch') void webview?.postMessage({ type: 'switched' });
  }

  async startInTerminal(automaticTarget?: Target) {
    if (this.terminalStart) return;
    if (this.homeState?.ready) {
      void vscode.window.showInformationMessage('Remote Codex 常驻服务已就绪。');
      return;
    }
    const binding = this.binding;
    const controller = this.terminalStart = new AbortController();
    this.update();
    const current = () => this.binding === binding && this.terminalStart === controller;
    try {
      // 自动重试固定为刚才连接失败的目标。手动重试允许使用修正后的配置。
      const target = automaticTarget ?? await this.resolveProject();
      if (!current() || !vscode.workspace.isTrusted) return;
      await startTerminal(target, controller.signal, !!automaticTarget);
      if (!current() || !vscode.workspace.isTrusted) return;
      if (this.view || this.panel) {
        this.homeTarget = target;
        await this.attach({ fromTerminal: true });
      } else await this.open();
    } catch (e) {
      if (!current()) return;
      if (!automaticTarget && !this.view?.visible && !this.panel?.visible) throw e;
      const detail = message(e);
      const original = this.error && this.error !== detail ? this.error + ' ' : '';
      this.error = automaticTarget ? original + 'VS Code 终端自动启动失败。' + detail : detail;
    } finally {
      controller.abort();
      if (this.terminalStart === controller) {
        this.terminalStart = undefined;
        this.update();
      }
    }
  }

  async stop() {
    const target = await this.resolveProject();
    const result = await vscode.window.showWarningMessage(
      '停止 ' + (target.host || target.distribution || '') + ' ' + (target.workspace?.name ?? target.folder) + ' 的常驻服务？历史会话将保留，其他窗口也会断开。', { modal: true }, '停止服务');
    if (!result) return;
    if (this.terminalStart) this.disconnect();
    // 面板关闭时也能停服。不传启动函数，确保停止命令永远不会创建 Codex 进程。
    let connection: Client | undefined;
    try {
      connection = await connectTarget(target, () => {}, () => {}, true);
      await connection.send({ type: 'stop' });
    } catch (e) {
      if (!['ECONNREFUSED', 'ENOENT'].includes((e as NodeJS.ErrnoException).code!)) throw e;
      void vscode.window.showInformationMessage('该项目没有运行中的常驻服务。');
    } finally { connection?.dispose(); }
    await this.context.workspaceState.update('folder', undefined);
    this.panel?.dispose();
  }

  dispose() {
    this.binding++;
    this.addresses.dispose();
    this.panel?.dispose();
    this.disconnect();
    this.bar.dispose();
  }
}

export function activate(context: vscode.ExtensionContext) {
  const workbench = new Workbench(context);
  const safe = (action: () => Promise<void>) => () =>
    action().catch(e => vscode.window.showErrorMessage('Remote Codex · ' + message(e)));
  context.subscriptions.push(workbench,
    vscode.window.onDidChangeWindowState(s => { if (s.focused) void safe(() => workbench.restore(false))(); }),
    vscode.commands.registerCommand('remoteCodex.editor', safe(() => workbench.openEditor())),
    vscode.commands.registerCommand('remoteCodex.projects', safe(() => workbench.projects())),
    vscode.commands.registerCommand('remoteCodex.open', safe(() => workbench.open())),
    vscode.commands.registerCommand('remoteCodex.startInTerminal', safe(() => workbench.startInTerminal())),
    vscode.commands.registerCommand('remoteCodex.reconnect', safe(() => workbench.open(true))),
    vscode.commands.registerCommand('remoteCodex.chooseProject', safe(() => workbench.open())),
    vscode.commands.registerCommand('remoteCodex.stop', safe(() => workbench.stop())));
  // 只有用户主动打开过的项目才自动恢复。首次安装不会给每个工作区启动一个后台进程。
  void safe(() => workbench.restore())();
  return removeLegacyLauncher(context.globalState, () => vscode.workspace.getConfiguration()).catch(error => {
    void vscode.window.showWarningMessage('Remote Codex 无法恢复旧版启动器设置。' + message(error));
  });
}
