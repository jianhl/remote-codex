import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import { additionalContext } from './ideContext';
import { exportChat, importChat } from './chatTransfer';
import { BackgroundModel } from './backgroundModel';
import { Approvals } from './approvals';
import { Replies } from './replies';
import { Additions, files } from './additions';
import { accessFrom, applySettings, modelOptions, permissionOptions, selection, startOptions, turnOptions, updateSettings } from './settings';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { message, validAccess, version, type Access, type Action, type Answer, type Entry, type Id, type Project, type Query,
  type Presence, type RunningChat, type Settings, type State, type Summary, type Task } from './protocol';
import { Client } from './client';
import { projectPaths } from './paths';
import type { Params, Rpc, ThreadResult, WireItem, WireTurn } from './rpc';
import { History, isRemoteThread, submittedAt, threadSummary, threadTitle } from './history';
import { historyFile, historyStamp, resolveLastTurn, writerNotice, writerPid } from './historySync';
import { idleSeconds } from './idle';
import { readUsage, type Usage } from './usage';
import { normalizedTier, readModels, validateSelection } from './models';
import { readProjectImage } from './images';
import { pictureReferences, readEntryImage } from './itemImages';
import { workspaceText } from './comparison';
import { resolveWorkspace, sameProject, workspaceOwners, type WorkspaceScope } from './workspace';

interface ObservedHistory {
  file?: string;
  stamp?: string;
  checked: number;
  checking?: boolean;
  conflict?: { pid?: number; notice: string; nextCheck: number };
}

type Enqueue = (run: () => Promise<void>) => Promise<void>;

const writerCheckMs = 2400;
const fallbackRetryMs = 12000;

function followWriter(pid: number | undefined) {
  const notice = writerNotice(pid);
  return { pid, notice, nextCheck: Date.now() + (pid === undefined ? fallbackRetryMs : writerCheckMs) };
}

function hasActiveWriter(error: unknown, threadId: string) {
  const conflict = /\bthread (\S+) already has (?:an active|a live local) writer\b/i.exec(message(error));
  return conflict?.[1] === threadId;
}

function clipped(text: string, max = 48000) {
  return text.length > max ? '…（前文已折叠）\n' + text.slice(-max) : text;
}

/** 历史和实时事件共用同一套展示规则，防止重启后角色、命令输出或文件差异丢失。 */
function entry(item: WireItem): Entry | undefined {
  const { id, status } = item;
  const pictures = pictureReferences(item);
  switch (item.type) {
    case 'userMessage': return { id, kind: 'user', clientId: item.clientId ?? undefined,
      startedAtMs: item.startedAtMs ?? undefined, text: clipped((item.content ?? [])
      .filter(x => x.type === 'text').map(x => x.text).join('\n')), pictures };
    case 'agentMessage': return { id, kind: 'assistant', phase: item.phase, text: clipped(item.text ?? ''),
      ...(item.questions?.length && { questions: item.questions }) };
    case 'plan': return { id, kind: 'plan', text: clipped(item.text ?? '') };
    case 'commandExecution': return {
      id, kind: 'command', text: item.command ?? '', status,
      output: clipped(item.aggregatedOutput ?? '', 16000),
    };
    case 'fileChange': {
      const changes = item.changes ?? [];
      const patch = changes.map(c => c.path + '\n' + c.diff).join('\n');
      // 保留原有的审批正文和旧客户端格式。截断后不再传递完整副本，也不把半个补丁当成可还原的文件。
      return { id, kind: 'files', text: changes.map(c => c.path).join('\n'), status,
        output: clipped(patch), changes: patch.length > 48000 ? undefined : changes };
    }
    case 'mcpToolCall': return {
      id, kind: 'tool', status, text: [item.server, item.tool].filter(Boolean).join(' / '), pictures,
    };
    case 'imageView': return { id, kind: 'tool', text: '查看图片', pictures };
    case 'imageGeneration': return { id, kind: 'tool', text: '生成图片', status, pictures };
    case 'dynamicToolCall':
    case 'functionCallOutput':
      return pictures ? { id, kind: 'tool', text: item.tool ?? item.name ?? '工具图片', status, pictures } : undefined;
    default: return undefined; // 内部推理、元数据和未知类型不投递到视图
  }
}

function upsert(task: Task, item: WireItem) {
  const next = entry(item);
  if (!next) return;
  let i = task.entries.findIndex(x => x.id === next.id);
  if (i < 0 && next.kind === 'user') {
    // 新版 App Server 会带回 clientId。旧版按原顺序消费等值的待接收消息，不能误合并两次相同的追加。
    i = task.entries.findIndex(x => x.status === 'queued' &&
      (next.clientId ? x.clientId === next.clientId : x.text === next.text));
  }
  if (i >= 0 && next.kind === 'user') {
    // 旧版回显可能没有提交标识和时间，保留它们供紧接着的下一次追加定位。
    next.clientId ??= task.entries[i].clientId;
    next.startedAtMs ??= task.entries[i].startedAtMs;
  }
  // completed 携带最终全文，替换增量拼出的临时版本，不能再次追加。
  if (i >= 0) task.entries[i] = next;
  else task.entries.push(next);
}

/** 以发送窗口最后看到的条目为准。多个窗口从同一位置追加时，保留后台的接收顺序。 */
function steerAnchor(entries: Entry[], afterEntryId?: string) {
  if (afterEntryId) {
    const seen = entries.findIndex(e => e.id === afterEntryId || e.clientId === afterEntryId);
    if (seen >= 0) return entries[Math.max(seen, entries.findLastIndex(e => e.kind === 'user'))].id;
  }
  return entries.at(-1)?.id;
}

function taskFrom(turn: WireTurn): Task {
  const task: Task = { id: turn.id, startedAt: turn.startedAt, completedAt: turn.completedAt,
    durationMs: turn.durationMs, status: turn.status, error: turn.error?.message, entries: [] };
  for (const item of turn.items ?? []) upsert(task, item);
  return task;
}

function busy(s: State) {
  return !!s.turnId || !!s.approvals.length || !s.historySnapshot && s.goal?.status === 'active';
}

function responseResumed(method: string, p: Params) {
  if (method === 'item/started') return !!p.item && p.item.type !== 'userMessage';
  if (method === 'item/completed') return ['agentMessage', 'reasoning', 'plan'].includes(p.item?.type ?? '');
  return !!p.delta && ['item/agentMessage/delta', 'item/plan/delta',
    'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta'].includes(method);
}

/** 一个工程共用 App Server 和提交索引，每个线程独立保存运行状态。
 *  客户端在接入时关注最近打开的会话。之后切换只改变本连接，其他窗口仍能跟踪原来的任务。
 */
export class Session {
  private active: State;
  private workspaceAccess: Access = 'auto';
  get state() { return this.active; }
  private readonly views = new Map<object, State>();
  private readonly scopes = new Map<object, WorkspaceScope>();
  private readonly presences = new Map<object, Presence>();
  private readonly threads = new Map<string, State>();
  private lastRename?: State['lastRename'];
  private lastDeleted?: string;
  private readonly naming = new Map<string, AbortController>();
  private readonly retryNotices = new WeakMap<State, string>();
  private readonly observed = new WeakMap<State, ObservedHistory>();
  private readonly coldTimers = new Map<State, NodeJS.Timeout>();
  private readonly unsubscribing = new Map<string, Promise<unknown>>();
  private submitting?: State;
  private readonly background: BackgroundModel;
  readonly approvals: Approvals;
  private readonly replies: Replies;
  private readonly discovered = new Map<string, string>();
  private readonly projects = new Map<string, { cwd: string; workspace?: WorkspaceScope }>();
  private readingUsage?: Promise<Usage>;
  private readonly catalogs = new Map<string, Awaited<ReturnType<typeof readModels>>>();
  private readonly readingModels = new Map<string, ReturnType<typeof readModels>>();
  // 有些 App Server 在 turn/start 的响应前就已通知实际生效的设置，后来的确认不能覆盖它。
  private readonly versions = new WeakMap<State, number>();
  private readonly deferred = new WeakMap<State, Settings>();
  private readonly history: History;
  private readonly additions: Additions;
  private readonly workspaceAdditions = new WeakMap<WorkspaceScope, Additions>();
  private readonly disabledPlugins = new WeakMap<State, string[]>();
  // 读历史期间仍可能收到当前线程的消息。等快照就绪后再合并，避免以历史覆盖最新状态。
  private loading?: { id: string; events?: [string, Params, Id?][] };

  constructor(private readonly rpc: Rpc, cwd: string, private readonly index: string, codexPid?: number,
    private readonly changed: (threadId?: string) => void = () => {}, private workspace?: WorkspaceScope,
    private readonly workspaceIndexes?: string, private readonly enqueue: Enqueue = run => run()) {
    this.history = new History(rpc);
    this.additions = new Additions(rpc, cwd);
    this.background = new BackgroundModel(rpc);
    this.approvals = new Approvals(rpc, changed, this.background);
    this.replies = new Replies(this.background, changed);
    this.active = this.blank(cwd, codexPid);
    this.active.ready = false;
  }

  private get folder() { return this.workspace?.roots[0] ?? this.state.cwd; }
  private get project() { return this.workspace?.id ?? this.folder; }

  updateWorkspace(scope: WorkspaceScope, client?: object) {
    if (client && !this.views.has(client)) throw new Error('窗口已断开。');
    if (!this.workspace || this.workspace.id !== scope?.id) throw new Error('会话所属的工作区不一致。');
    const workspace = resolveWorkspace(scope);
    if (JSON.stringify(this.workspace) !== JSON.stringify(workspace)) {
      this.workspace = workspace;
      if (existsSync(this.index)) this.save(this.active);
    }
    if (client) this.scopes.set(client, this.workspace);
  }

  private scope(client?: object) { return (client && this.scopes.get(client)) || this.workspace; }

  private addMenu(scope?: WorkspaceScope) {
    if (!scope) return this.additions;
    let additions = this.workspaceAdditions.get(scope);
    if (!additions) {
      additions = new Additions(this.rpc, scope.roots[0], scope.roots);
      this.workspaceAdditions.set(scope, additions);
    }
    return additions;
  }

  private blank(cwd: string, codexPid?: number, history: State['history'] = []): State {
    return { cwd, pid: process.pid, agentVersion: version, codexPid, isolated: true, executionHost: process.env.WSL_DISTRO_NAME || hostname(),
      history, ready: true, threadId: null, turnId: null,
      supportsSessionSettings: true, supportsUsage: true, supportsSubmissionTime: true, supportsSteer: true, supportsSettings: true, supportsAdd: true,
      supportsSteerAnchor: true,
      supportsImages: true, supportsChangeText: true, supportsQuestionCards: true, supportsFirstChoice: true, supportsServiceTier: true,
      supportsWorkspaceScope: true,
      supportsWriterConflict: true,
      supportsEntryImages: true,
      supportsHistoryPages: true,
      supportsAllChats: true,
      supportsCrossProjectActivity: true,
      supportsThreadRename: true,
      supportsThreadDelete: true,
      supportsChatTransfer: true,
      supportsPassiveHistory: true,
      supportsHistorySync: true,
      supportsWriterRecovery: true,
      supportsRecordedImages: true,
      supportsSharedLogin: true,
      access: this.workspaceAccess, model: '', tasks: [], approvals: [], notice: '' };
  }

  attach(client: object) { this.views.set(client, this.active); }

  presence(client: object, settings: Presence) {
    if (!this.views.has(client)) return;
    this.presences.delete(client);
    this.presences.set(client, settings);
    this.refreshPresence();
  }

  // 只有正在显示该会话的工作台才能答题。切换、隐藏和断开都可能令一个会话无人查看。
  private refreshPresence() {
    const viewers = new Map<State, Presence>();
    // 同一工程的任一窗口要求人工处理时，其他窗口不能靠后连入或切换焦点开启代签。
    // 后台仍保留已上报但暂时隐藏的窗口。未上报配置的只读查询连接不改变审批方式。
    const manual = [...this.presences.values()].some(p => p.approvalMode !== 'automatic');
    let last: Presence | undefined;
    for (const [client, settings] of this.presences) {
      const effective: Presence = manual ? { ...settings, approvalMode: 'manual' } : settings;
      if (effective.visible) {
        const s = this.views.get(client);
        if (s) viewers.set(s, effective);
      }
      if (!last?.visible || effective.visible) last = effective;
    }
    this.approvals.presence(last, viewers);
    for (const s of this.threads.values()) if (!viewers.has(s)) this.replies.unattended(s);
  }

  watching(client: object, threads: Set<string>) {
    const id = this.views.get(client)?.threadId;
    return !!id && threads.has(id);
  }
  detach(client: object) {
    this.views.delete(client);
    this.scopes.delete(client);
    if (this.presences.delete(client)) this.refreshPresence();
    this.prune();
  }

  get idle() {
    return this.active.ready && !this.loading && !this.submitting && ![...this.threads.values()].some(busy);
  }

  /** 冷会话可用历史重新加载。保留最后打开的会话供重连，不能释放另一窗口还在看的线程。
   *  独立模式也要通知 CLI 取消订阅，仅删除本地 Map 不会释放服务端订阅。 */
  private prune(expired?: State) {
    const watched = new Set(this.views.values());
    for (const [id, s] of this.threads) {
      const keep = s === this.active || s === this.submitting || id === this.loading?.id
        || watched.has(s) || busy(s) || this.deferred.has(s);
      // 短时间切回时保留本轮设置和待确认的建议。独立模式最多缓存 12 条，离开一分钟后释放。
      if (!keep && this.threads.size <= 12 && s !== expired) {
        if (!this.coldTimers.has(s)) this.coldTimers.set(s, setTimeout(() => {
          this.prune(s);
          this.changed();
        }, 60000).unref());
        continue;
      }
      clearTimeout(this.coldTimers.get(s));
      this.coldTimers.delete(s);
      if (keep) continue;
      this.replies.clear(s);
      this.threads.delete(id);
      if (s.historySnapshot) continue;
      const done = this.rpc.request('thread/unsubscribe', { threadId: id }, 5000)
        .catch(() => {}).finally(() => this.unsubscribing.delete(id));
      this.unsubscribing.set(id, done);
    }
  }

  snapshot(client: object): State {
    const s = this.views.get(client) ?? this.active;
    const workspace = this.scope(client);
    const running: NonNullable<State['running']> = [];
    for (const [id, thread] of this.threads) {
      if (!busy(thread)) continue;
      const first = thread.tasks[0]?.entries.find(e => e.kind === 'user');
      const a = thread.approvals[0];
      running.push({ id, title: thread.threadTitle || first?.text.trim().slice(0, 100) || '正在执行的会话',
        updated: thread.history.find(row => row.id === id)?.updated,
        pending: a && (a.questions ? 'question' : 'approval'), deadline: a?.deadline });
    }
    return { ...s, workspace, cwd: (s.threadId ? undefined : workspace?.roots[0]) ?? s.cwd,
      workspaceAccess: this.workspaceAccess,
      access: !s.threadId || s.historySnapshot ? this.workspaceAccess : s.access,
      notice: s.notice || this.retryNotices.get(s) || '',
      ready: this.active.ready, automaticApprovals: this.approvals.automatic,
      connections: this.views.size, running, lastRename: this.lastRename, lastDeleted: this.lastDeleted,
      cachedThreads: this.threads.size, idleSeconds, serverTime: Date.now() };
  }

  async restore() {
    const index = this.index;
    if (existsSync(index)) {
      const data = JSON.parse(readFileSync(index, 'utf8'));
      const matches = this.workspace ? data.workspace?.id === this.workspace.id : data.cwd === this.state.cwd;
      if (!matches || !Array.isArray(data.history)) throw new Error('项目绑定损坏或路径不匹配');
      if (validAccess(data.workspaceAccess)) this.state.access = this.workspaceAccess = data.workspaceAccess;
      // 旧索引的时间可能是一次点击。保留归属关系，但绝不将这样的时间用作提交时间。
      this.state.history = data.submissionTimes ? data.history : data.history.map(({ id }: { id: string }) => ({ id, updated: 0 }));
      if (data.active) {
        // 上次打开的外部 CLI 会话未必在本地发送过消息。恢复仍须通过 thread/read 校验所属目录。
        this.discovered.set(data.active, this.project);
        try { await this.openThread(data.active, this.active); }
        catch (error) {
          // 保留原 ID，禁止下一条消息在用户不知情时落入一个新的空线程。
          this.state.threadId = data.active;
          this.state.notice = '恢复失败，请从会话菜单重试或新建会话。' + message(error);
        }
      }
    }
    this.state.ready = true;
  }

  private save(s: State, submitted?: number, workspaceAccess = this.workspaceAccess) {
    const { cwd, threadId, history } = s;
    // 原地维护共享的提交索引。切换和修改设置不改变排序，追加只更新其所属线程。
    if (threadId && submitted) {
      const i = history.findIndex(x => x.id === threadId);
      if (i !== -1) history.splice(i, 1);
      // 工作区归属只在新建会话时登记。
      if (!this.workspace || i !== -1) history.unshift({ id: threadId, updated: submitted });
    }
    const data = { cwd, workspace: this.workspace, workspaceAccess, active: this.active.threadId, submissionTimes: true, history };
    // 先写临时文件，再在同一文件系统内原子替换。索引里不另存对话、审批内容或密钥。
    writeFileSync(this.index + '.tmp', JSON.stringify(data), { mode: 0o600 });
    renameSync(this.index + '.tmp', this.index);
    this.workspaceAccess = workspaceAccess;
  }

  private bind(s: State, result: ThreadResult, turns: WireTurn[], next: string | null = null) {
    if (result.thread.cwd !== s.cwd) throw new Error('Codex 返回的线程目录与当前项目不一致');
    s.model = result.model;
    s.effort = result.reasoningEffort ?? undefined;
    s.serviceTier = normalizedTier(result.serviceTier);
    s.access = accessFrom(result) ?? s.access;
    s.plan = result.collaborationMode?.mode === 'plan';
    this.disabledPlugins.set(s, result.disabledPluginIds ?? []);
    this.observed.delete(s);
    s.historySnapshot = undefined;
    s.writerConflict = undefined;
    s.threadId = result.thread.id;
    s.threadTitle = threadTitle(result.thread);
    s.tasks = turns.map(taskFrom);
    s.historyCursor = next;
    s.earlierTurns = !!next;
    s.turnId = s.tasks.findLast(t => t.status === 'inProgress')?.id ?? null;
    s.live = s.turnId ? selection(s) : undefined;
    s.notice = '';
    this.retryNotices.delete(s);
    this.threads.set(s.threadId, s);
    this.trimRecent(s);
    this.replies.show(s);
  }

  /** 全局视图按工作区或目录聚合。 */
  private async projectPage(cursor: string | null, scope?: WorkspaceScope): Promise<Answer> {
    const groups = new Map<string, Project>();
    const add = (cwd: string, time: number, count: number, name?: string, workspace?: WorkspaceScope) => {
      if (!cwd || !isAbsolute(cwd)) return;
      const id = workspace?.id ?? cwd;
      this.projects.set(id, { cwd, workspace });
      const row = groups.get(id) ?? { cwd, ...(workspace && { id, workspaceFile: workspace.file }),
        name: workspace?.name || name || basename(cwd) || cwd, count: 0, updated: 0 };
      row.count += count;
      row.updated = Math.max(row.updated, time);
      groups.set(id, row);
    };
    if (!cursor) {
      // project/list 属于实验 API，部分 CLI 没有登记工程。此时仍能从 thread/list 的 cwd 发现目录。
      type NativePage = { data: { name: string; roots: { path: string }[]; updatedAt: number }[];
        nextCursor: string | null };
      let next: string | null = null;
      const visited = new Set<string>();
      do {
        const page: NativePage | undefined = await this.rpc.request<NativePage>('project/list',
          { cursor: next, limit: 100 }).catch(() => undefined);
        if (!page) break;
        for (const project of page.data) {
          for (const root of project.roots) add(root.path, 0, 0, project.name);
        }
        next = page.nextCursor;
        if (next && visited.has(next)) break;
        if (next) visited.add(next);
      } while (next);
      add(scope?.roots[0] ?? this.folder, 0, 0, undefined, scope);
      for (const root of scope?.roots ?? []) add(root, 0, 0);
    }
    const page = await this.history.list(cursor);
    const owners = workspaceOwners(this.workspaceIndexes);
    for (const thread of page.data) {
      const owner = owners.get(thread.id);
      add(owner?.roots[0] ?? thread.cwd, submittedAt(thread), 1, undefined, owner);
    }
    return { type: 'projects', projects: [...groups.values()], next: page.nextCursor };
  }

  /** 全局模式只接受全局列表实际发现的目录和工作区。 */
  async query(query: Query, client?: object): Promise<Answer> {
    const s = client ? this.views.get(client) ?? this.state : this.state;
    if (!s.ready) throw new Error('服务还在初始化');
    const scope = this.scope(client);
    const folder = scope?.roots[0] ?? s.cwd;
    const cwd = s.threadId ? s.cwd : folder;
    const roots = scope?.roots ?? [cwd];
    if (query.type === 'usage') {
      // 多个窗口恰好同时打开时合并请求，完成后立即释放，下一次刷新始终读取新数据。
      this.readingUsage ??= readUsage(this.rpc).finally(() => { this.readingUsage = undefined; });
      return this.readingUsage;
    }
    if (query.type === 'image') {
      const base = query.cwd ?? cwd;
      if (query.project !== scope?.id || !roots.includes(base))
        throw new Error('请在所属工程查看图片');
      return readProjectImage(base, query.source, roots);
    }
    if (query.type === 'entryImage') {
      // 全部工程的预览沿用已发现并经 thread/read 核验的原工程，不能取当前目录下的同名文件。
      const project = this.discovered.get(query.threadId) ?? this.project;
      const thread = this.threads.get(query.threadId) ?? await this.checkProject(query.threadId, project);
      const workspace = project === this.project ? scope : this.projects.get(project)?.workspace;
      return readEntryImage(this.rpc, query, thread.cwd, workspace?.roots ?? [thread.cwd]);
    }
    if (query.type === 'turnHistory' || query.type === 'entryHistory') {
      // 恢复失败时也保留了原线程 ID，只有校验过归属的已加载会话可继续翻页。
      if (query.threadId !== s.threadId || this.threads.get(query.threadId) !== s)
        throw new Error('会话已切换，请重新打开执行记录');
      if (query.type === 'turnHistory') {
        return { type: 'turnHistory', threadId: query.threadId, ...await this.historyPage(query.threadId, query.cursor) };
      }
      const { threadId, turnId, before } = query;
      // App Server 用条目锚点查找已显示条目之前的记录，后续页沿用服务端游标。
      const cursor = query.cursor ?? (before ? { type: 'item', itemId: before } : undefined);
      const page = await this.rpc.request<{ data: { turnId: string; item: WireItem }[]; nextCursor?: string | null }>(
        'thread/items/list', { threadId, turnId, sortDirection: 'desc', limit: 10, cursor });
      const entries = page.data.filter(row => row.turnId === turnId).reverse().flatMap(row => entry(row.item) ?? []);
      return { type: 'entryHistory', threadId, turnId, entries, next: page.nextCursor ?? null };
    }
    if (query.type === 'changeText') {
      const root = query.root ?? cwd;
      if (!roots.includes(root)) throw new Error('只能打开当前工程内的文件。');
      const text = await workspaceText(root, query.path);
      if (text === undefined) throw new Error('映射窗口只能读取不超过 2 MiB 的 UTF-8 文本，请在远程工程中打开文件。');
      return { type: 'changeText', text };
    }
    if (query.type === 'files') return files(this.rpc, cwd, query, roots);
    if (query.type === 'plugins' || query.type === 'apps') {
      const thread = query.threadId ? this.threads.get(query.threadId) : undefined;
      if (query.threadId && !thread) throw new Error('会话已切换，请重新打开添加菜单。');
      const result = await this.addMenu(scope).catalog(query);
      const disabled = thread && this.disabledPlugins.get(thread);
      return query.type === 'plugins' && disabled?.length
        ? { ...result, items: result.items.filter(x => !disabled.includes(x.id)) } : result;
    }
    if (query.type === 'models') return this.models(cwd);
    if (query.type === 'projects') return this.projectPage(query.cursor, scope);
    if (query.type === 'browse' && query.all) {
      // 直接按提交时间跨目录分页，不能把目录统计页拼起来，否则新会话会被埋在后页。
      const page = await this.history.list(query.cursor);
      const owners = workspaceOwners(this.workspaceIndexes);
      const peers = new Map<string, { cwd: string; workspace?: WorkspaceScope }>();
      const rows: Summary[] = page.data.flatMap(thread => {
        const workspace = owners.get(thread.id);
        const cwd = workspace?.roots[0] ?? thread.cwd;
        if (!cwd || !isAbsolute(cwd)) return [];
        const project = workspace?.id ?? cwd;
        const location = { cwd, workspace };
        this.projects.set(project, location);
        if (project !== this.project) peers.set(project, location);
        this.discovered.set(thread.id, project);
        return [{ ...threadSummary(thread), project, projectName: workspace?.name || basename(cwd) || cwd }];
      });
      // App Server 的 thread/list 只知道本进程已加载的会话。每个所属工程只读一次已有服务。
      const running = new Map<string, Map<string, RunningChat>>();
      await Promise.all([...peers].map(async ([project, location]) => {
        try {
          const peer = await Client.readState(projectPaths(location.cwd, undefined, false, location.workspace));
          if (peer?.ready && peer.isolated && sameProject(peer, location))
            running.set(project, new Map(peer.running?.map(row => [row.id, row])));
        } catch { /* 已关闭或无法响应的工程仍然可以浏览历史。 */ }
      }));
      for (const row of rows) {
        const live = row.project && running.get(row.project)?.get(row.id);
        if (live) row.activity = { pending: live.pending };
      }
      return { type: 'page', cwd: folder, project: this.project, all: true, rows, next: page.nextCursor };
    }
    if (query.type === 'locate' || query.type === 'exportChat') {
      // 仅根据已列出的 ID 重新核对实际归属。打开会话前不预读对话正文。
      const project = this.discovered.get(query.threadId) ??
        (this.state.history.some(row => row.id === query.threadId) ? this.project : undefined);
      if (!project) throw new Error('请刷新历史记录后重试。');
      const thread = await this.checkProject(query.threadId, project);
      if (query.type === 'exportChat')
        return { type: 'exportChat', threadId: thread.id, chat: await exportChat(this.rpc, thread.id, threadTitle(thread)) };
      const workspace = project === this.project ? scope : this.projects.get(project)?.workspace;
      return { type: 'locate', threadId: thread.id, cwd: thread.cwd, workspace, title: threadTitle(thread) };
    }
    const project = query.project ?? this.project;
    const location = project === this.project ? { cwd: folder, workspace: scope } : this.projects.get(project);
    if (!location) throw new Error('请先从全部工程选择目录');
    const { workspace } = location;
    if (query.type === 'browse') {
      const owners = workspaceOwners(this.workspaceIndexes);
      const page = await this.history.browse(location.cwd, query.cursor, query.find,
        workspace || scope || owners.size ? { id: workspace?.id, owners } : undefined);
      for (const row of page.rows) this.discovered.set(row.id, project);
      return page;
    }
    const threadId = query.threadId;
    // 正在生成的这一轮可能还未刷盘。只在预览运行中会话的第一页时取实时快照。
    const live = this.threads.get(threadId);
    if (!query.cursor && project === this.project && live?.turnId)
      return { type: 'preview', cwd: live.cwd, workspace, threadId, tasks: live.tasks, next: live.historyCursor ?? null };
    const thread = await this.checkProject(threadId, project);
    const page = await this.historyPage(threadId, query.cursor);
    if (!query.cursor) await resolveLastTurn(this.rpc.codexHome, thread, page.tasks.at(-1));
    return { type: 'preview', cwd: thread.cwd, workspace, threadId, ...page };
  }

  private models(cwd: string) {
    let reading = this.readingModels.get(cwd);
    if (!reading) {
      reading = readModels(this.rpc, cwd).then(result => {
        this.catalogs.set(cwd, result);
        return result;
      }).finally(() => { this.readingModels.delete(cwd); });
      this.readingModels.set(cwd, reading);
    }
    return reading;
  }

  private async checkProject(id: string, project = this.project) {
    if (this.discovered.get(id) !== project && !(project === this.project && this.state.history.some(t => t.id === id)))
      throw new Error('不属于本项目的会话');
    // resume 的 cwd 是运行配置覆盖项，不能用它判断原始归属。必须先只读检查真实元数据。
    const { thread } = await this.rpc.request<Pick<ThreadResult, 'thread'>>('thread/read', { threadId: id, includeTurns: false });
    const owner = workspaceOwners(this.workspaceIndexes).get(thread.id);
    if (!isRemoteThread(thread) || thread.id !== id || (owner?.id ?? thread.cwd) !== project) throw new Error('会话目录与当前工程不一致');
    return thread;
  }

  /** 在队列外等待模型。只有最终的元数据操作与手动改名、删除串行执行。 */
  private async autoTitle(s: State, prompt: string) {
    const id = s.threadId;
    if (!id || s.threadTitle || !prompt.trim()) return;
    const controller = new AbortController();
    this.naming.set(id, controller);
    try {
      const name = await this.background.title(s, prompt, controller.signal);
      if (!name || controller.signal.aborted) return;
      await this.enqueue(async () => {
        if (controller.signal.aborted) return;
        const thread = await this.checkProject(id);
        if (controller.signal.aborted) return;
        const saved = threadTitle({ name: thread.name });
        if (!saved) await this.rpc.request('thread/name/set', { threadId: id, name });
        if (controller.signal.aborted) return;
        this.updateTitle(id, saved ?? name);
        this.changed();
      });
    } catch { /* 生成失败时继续显示首条消息的预览，不干扰主任务。 */ }
    finally { this.naming.delete(id); }
  }

  private updateTitle(id: string, title: string) {
    this.naming.get(id)?.abort();
    const s = this.threads.get(id);
    if (s) {
      s.threadTitle = title;
      // 作废改名前已经发出的历史读取，保留该会话的写入冲突和文件监视状态。
      const watch = this.observed.get(s);
      if (watch?.checking) this.observed.set(s, { ...watch, checking: false });
    }
    this.lastRename = { id, title };
  }

  /** 只在所属工程的操作队列里删除。App Server 负责检查其他写入进程和清理持久化数据。 */
  private async deleteChat(threadId: string) {
    const thread = await this.checkProject(threadId);
    const cached = this.threads.get(threadId);
    if ((cached && busy(cached)) || thread.status?.type === 'active')
      throw new Error('聊天仍在执行或等待确认，请先停止任务或等待完成。');
    if (cached?.writerConflict || cached?.historySnapshot && cached.tasks.at(-1)?.status === 'inProgress')
      throw new Error('其他进程正在使用此聊天，请刷新历史记录后重试。');
    try {
      await this.rpc.request('thread/delete', { threadId });
    } catch (error) {
      if ((error as { code?: number })?.code === -32601)
        throw new Error('执行端 Codex 暂不支持删除，请更新后重试。');
      if (hasActiveWriter(error, threadId)) throw new Error('其他进程正在使用此聊天，释放后再删除。');
      throw error;
    }
    this.naming.get(threadId)?.abort();
    if (cached) {
      this.replies.clear(cached);
      this.observed.delete(cached);
      clearTimeout(this.coldTimers.get(cached));
      this.coldTimers.delete(cached);
      this.threads.delete(threadId);
    }
    this.discovered.delete(threadId);
    if (this.lastRename?.id === threadId) this.lastRename = undefined;
    this.lastDeleted = threadId;
    const { history, codexPid } = this.active;
    const index = history.findIndex(row => row.id === threadId);
    if (index !== -1) history.splice(index, 1);
    // 只重置正在看这条会话的窗口。不同窗口各自得到独立的空会话。
    if (this.active.threadId === threadId) this.active = this.blank(this.folder, codexPid, history);
    for (const [client, view] of this.views) {
      if (view.threadId === threadId) this.views.set(client, this.blank(this.folder, codexPid, history));
    }
    this.refreshPresence();
    this.save(this.active);
  }

  private async notifyTitleOwner(project: string, threadId: string) {
    // thread/name/updated 仅发给写入标题的 App Server。通知已有的所属后台自行核验并重读，
    // 不启动其他工程，不传标题或路径，也不在两个工程的操作队列之间相互等待。
    const location = this.projects.get(project);
    if (!location) return;
    let client: Client | undefined;
    let peer: State | undefined;
    try {
      client = await Client.connect(projectPaths(location.cwd, undefined, false, location.workspace),
        state => { peer = state; }, () => {});
      if (peer?.ready && peer.isolated && peer.supportsThreadRename && sameProject(peer, location))
        await client.send({ type: 'refreshTitle', threadId });
    } catch { /* 标题已经保存，离线工程下次打开时从 Codex 读取。 */ }
    finally { client?.dispose(); }
  }

  private async turns(threadId: string, cursor?: string | null, limit = 40) {
    // 服务按从新到旧分页，每页内按自然阅读顺序显示。下一页的游标由服务端产生，前端不推算偏移量。
    const page = await this.rpc.request<{ data: WireTurn[]; nextCursor?: string | null }>('thread/turns/list',
      { threadId, sortDirection: 'desc', itemsView: 'full', limit, cursor });
    page.data.reverse();
    return page;
  }

  private async historyPage(threadId: string, cursor?: string | null) {
    const page = await this.turns(threadId, cursor, 10);
    const tasks = page.data.map(taskFrom);
    // 翻页游标跨过了这一整页。分别限制每轮的大小，保证页内每轮都有入口。
    for (const task of tasks) this.trim([task], 120000);
    return { tasks, next: page.nextCursor ?? null };
  }

  private async recentHistory(threadId: string) {
    const [turns, goal] = await Promise.all([this.turns(threadId),
      this.rpc.request<{ goal: State['goal'] | null }>('thread/goal/get', { threadId }, 5000).catch(() => undefined)]);
    return { turns, goal: goal?.goal ?? undefined };
  }

  // 只跟踪可见的历史。同一线程的多个视图共用一次检查，仅重新订阅时进入工程队列。
  pollHistory() {
    const checks: Promise<void>[] = [];
    for (const [client, presence] of this.presences) {
      const s = this.views.get(client);
      if (!presence.visible || !s?.historySnapshot || !s.threadId || this.submitting === s) continue;
      const watch = this.observed.get(s);
      if (!watch || watch.checking) continue;
      watch.checking = true;
      checks.push(this.syncHistory(s, s.threadId, client, watch).catch(() => {
        // 轮次落盘和归档时可能暂时无法读取。保留上一份快照，下一次检查再试。
      }).finally(() => { watch.checking = false; }));
    }
    return Promise.all(checks);
  }

  private async syncHistory(s: State, id: string, client: object, watch: ObservedHistory) {
    const scope = this.scope(client);
    const current = () => this.observed.get(s) === watch && this.views.get(client) === s &&
      this.presences.get(client)?.visible === true && this.scope(client) === scope && this.submitting !== s;
    // 其他进程释放写入锁时，对话文件可能完全不变。
    const conflict = watch.conflict;
    if (conflict && Date.now() >= conflict.nextCheck) {
      const owner = await writerPid(this.rpc.codexHome, id);
      conflict.nextCheck = Date.now() + (owner === undefined ? fallbackRetryMs : writerCheckMs);
      if (owner !== undefined && (owner === 0 || owner !== conflict.pid)) {
        return this.enqueue(async () => {
          if (!current() || !s.writerConflict) return;
          await this.openThread(id, s, scope);
          this.changed();
        });
      }
    }
    const stamp = await historyStamp(watch.file);
    if (stamp === watch.stamp) {
      // 没有本地文件时退回定期查询。文件未变时只复查写入进程是否异常退出。
      if (Date.now() - watch.checked < 5000) return;
      watch.checked = Date.now();
      if (stamp) {
        const last = s.tasks.at(-1);
        if (last?.status !== 'inProgress' || await writerPid(this.rpc.codexHome, id, last.startedAt)) return;
      }
    }
    if (!current()) return;
    const thread = await this.checkProject(id);
    if (thread.cwd !== s.cwd || !current()) return;
    await this.readSnapshot(s, thread, conflict, current);
  }

  private async readSnapshot(s: State, thread: ThreadResult['thread'], conflict?: ObservedHistory['conflict'], current?: () => boolean) {
    // 在请求之前取文件版本。查询期间写入的新内容留给下一次同步。
    const file = historyFile(this.rpc.codexHome, thread);
    const stamp = await historyStamp(file);
    const { turns, goal } = await this.recentHistory(thread.id);
    const tasks = turns.data.map(taskFrom);
    await resolveLastTurn(this.rpc.codexHome, thread, tasks.at(-1));
    // 显式切换、手动刷新或取得写入权后，迟到的后台读取不能覆盖新状态。
    if (current && !current()) return;
    this.observed.set(s, { file, stamp, conflict, checked: Date.now() });
    // thread/read 可提供上次的模型，但不能据此推断权限或接管另一进程的在途轮次。
    const next: State = {
      ...s, cwd: thread.cwd, threadId: thread.id, threadTitle: threadTitle(thread), tasks, goal,
      historyCursor: turns.nextCursor ?? null, earlierTurns: !!turns.nextCursor,
      model: thread.model ?? '', effort: thread.reasoningEffort ?? undefined, historySnapshot: true,
      writerConflict: conflict ? true : undefined, notice: conflict?.notice ?? '',
    };
    this.trimRecent(next);
    if (current && isDeepStrictEqual(s, next)) return;
    Object.assign(s, next);
    this.threads.set(thread.id, s);
    if (conflict || s.tasks.at(-1)?.status !== 'completed') this.replies.clear(s);
    else this.replies.show(s);
    if (current) this.changed(thread.id);
  }

  private async openThread(id: string, s: State, scope = this.workspace, writeAccess?: Access) {
    // 快速切回时不得让旧的取消订阅落在新的 resume 之后。
    if (this.unsubscribing.has(id)) await this.unsubscribing.get(id);
    const thread = await this.checkProject(id);
    if (s.threadId && s.cwd !== thread.cwd) throw new Error('会话执行目录已改变，请重新打开。');
    // thread/resume 会取得独占写入权，只在写入时恢复。
    if (!writeAccess) {
      const pid = s.writerConflict && await writerPid(this.rpc.codexHome, id);
      return this.readSnapshot(s, thread, pid ? followWriter(pid) : undefined);
    }
    this.loading = { id, events: [] };
    try {
      const result = await this.rpc.request<ThreadResult>('thread/resume',
        // 历史快照首次取得写入权时使用工作区选择，仍以服务器返回的实际权限为准。
        { threadId: id, excludeTurns: true, ...permissionOptions(writeAccess),
          runtimeWorkspaceRoots: scope?.roots ?? [thread.cwd] }).catch(error => {
        if (!hasActiveWriter(error, id)) throw error;
        return undefined;
      });
      if (!result) {
        const pid = await writerPid(this.rpc.codexHome, id);
        await this.readSnapshot(s, thread, followWriter(pid));
        throw new Error(s.notice);
      }
      if (result.thread.id !== id) throw new Error('返回的会话 ID 不匹配');
      // 旧版或关闭目标功能的执行端仍可打开历史。加载过程中到达的目标通知会在 finally 里覆盖旧值。
      const { turns, goal } = await this.recentHistory(id);
      s.cwd = thread.cwd;
      s.access = 'custom';
      this.bind(s, result, turns.data, turns.nextCursor);
      s.goal = goal;
    } finally {
      const queued = this.loading.events!;
      this.loading.events = undefined;
      try { for (const event of queued) this.event(...event); }
      finally { this.loading = undefined; }
    }
  }

  async act(action: Action, client?: object) {
    const s = client ? this.views.get(client) : this.active;
    if (!s || !s.ready) throw new Error('服务还在初始化或窗口已断开');
    if (action.type === 'deleteChat') return this.deleteChat(action.threadId);
    if (action.type === 'workspaceAccess') {
      if (s.threadId) throw new Error('会话已切换，请重新选择审批方式。');
      this.save(s, undefined, action.access);
      s.access = action.access;
      return;
    }
    if (action.type === 'importChat') {
      const scope = this.scope(client);
      const cwd = scope?.roots[0] ?? s.cwd;
      const next = this.blank(cwd, s.codexPid, s.history);
      const result = await importChat(this.rpc, action.chat, startOptions(cwd, { access: this.workspaceAccess }, scope?.roots));
      const threadId = result.thread.id;
      if (this.threads.has(threadId) || s.history.some(row => row.id === threadId))
        throw new Error('返回的会话已存在，未覆盖原记录。');
      // fork 成功后会话已经落盘。即使读取或改名失败，也要保留工作区归属，避免误入根目录的历史。
      if (scope) {
        next.history.unshift({ id: threadId, updated: Date.now() });
        this.save(s);
      }
      try {
        const turns = await this.turns(threadId);
        if (!turns.data.length) throw new Error('执行端未返回对话轮次。');
        this.bind(next, result, turns.data, turns.nextCursor);
      } catch (e) {
        await this.rpc.request('thread/unsubscribe', { threadId }, 5000).catch(() => {});
        throw new Error('已创建导入会话，请从历史记录重新打开。' + message(e));
      }
      try {
        await this.rpc.request('thread/name/set', { threadId, name: action.chat.title });
        next.threadTitle = action.chat.title;
      } catch (e) { next.notice = '聊天已导入，保存标题失败。' + message(e); }
      this.select(next, client, Date.now());
      return;
    }
    if (action.type === 'rename' || action.type === 'refreshTitle') {
      const { threadId } = action;
      const project = action.type === 'rename' ? this.discovered.get(threadId) ?? this.project : this.project;
      const thread = await this.checkProject(threadId, project);
      if (action.type === 'refreshTitle') {
        const title = threadTitle(thread);
        if (title) this.updateTitle(threadId, title);
        return;
      }
      // 只写会话元数据。无需切换、恢复线程或改动提交索引，也不会抢占正在运行的轮次。
      const name = action.name.trim();
      this.naming.get(threadId)?.abort();
      await this.rpc.request('thread/name/set', { threadId, name });
      this.updateTitle(threadId, name);
      if (project !== this.project) void this.notifyTitleOwner(project, threadId);
      return;
    }
    if (action.type === 'refreshHistory') {
      if (s.historySnapshot && s.threadId === action.threadId)
        await this.openThread(action.threadId, s, this.scope(client));
      return;
    }
    if (s.writerConflict && action.type !== 'switch' && action.type !== 'stop')
      throw new Error(s.notice);
    // 这些写操作经过工程队列串行执行。等待 CLI 应答时最后一个窗口可能恰好断开。
    if (['send', 'reply', 'goal', 'settings'].includes(action.type)) {
      this.submitting = s;
      try { return await this.apply(action, s, client); }
      finally { this.submitting = undefined; this.prune(); }
    }
    return this.apply(action, s, client);
  }

  private select(next: State, client?: object, submitted?: number) {
    if (client && this.views.has(client)) this.views.set(client, next);
    this.active = next;
    if (client && this.presences.get(client)?.visible) this.refreshPresence();
    this.save(next, submitted);
    this.prune();
  }

  private async apply(action: Exclude<Action, { type: 'refreshHistory' | 'rename' | 'refreshTitle' | 'workspaceAccess' | 'importChat' | 'deleteChat' }>, s: State, client?: object) {
    const scope = this.scope(client);
    const folder = scope?.roots[0] ?? s.cwd;
    const cwd = s.threadId ? s.cwd : folder;
    if (action.type === 'questionInput') {
      if (client && !this.presences.get(client)?.visible) return;
      if (s.replyCard?.token === action.token) this.replies.edit(s, action.token);
      else this.approvals.edit(s, action.token);
      return;
    }
    if (action.type === 'answer' || action.type === 'decide' || action.type === 'elicit'
      || action.type === 'approvalOption') return this.approvals.act(s, action);
    if (action.type === 'reply') {
      const text = this.replies.response(s, action.token, action.answers);
      if (!text) return;
      action = { type: 'send', threadId: s.threadId, text, ide: action.ide };
    }
    if (action.type === 'stop') {
      if (!this.idle)
        throw new Error('请先完成或中断当前工程的所有任务');
      return;
    }
    if (action.type === 'switch') {
      const id = action.threadId;
      const cached = id ? this.threads.get(id) : undefined;
      const next = cached ?? this.blank(folder, s.codexPid, s.history);
      if (id && (!cached || cached.historySnapshot)) await this.openThread(id, next, scope);
      this.select(next, client);
      return;
    }
    if (action.type === 'steer') {
      // 追加到指定轮次，不能借机变更原任务的审批方式或沙箱。
      if (s.threadId !== action.threadId || s.turnId !== action.turnId)
        throw new Error('目标任务已结束或已切换，追加内容已保留，请确认后重新提交。');
      const sentAt = Date.now();
      const task = s.tasks.find(t => t.id === action.turnId);
      const anchor = task && steerAnchor(task.entries, action.afterEntryId);
      const clientUserMessageId = randomUUID();
      const { text, input } = await this.addMenu(scope).input(s.threadId, action.text, action.attachments, this.disabledPlugins.get(s), cwd);
      await this.rpc.request('turn/steer', { threadId: action.threadId, expectedTurnId: action.turnId,
        clientUserMessageId, input, additionalContext: additionalContext(action.ide) });
      if (task) {
        // 读附件和等待回执期间可能又有输出，上一条追加也可能已从本地 id 换成服务端 id。
        const entries = task.entries;
        const at = anchor ? entries.findIndex(e => e.id === anchor || e.clientId === anchor) + 1 : 0;
        const echo = entries.findIndex((e, i) => i >= at && e.kind === 'user'
          && (e.clientId ? e.clientId === clientUserMessageId : e.text === text));
        if (echo > at) {
          const [received] = entries.splice(echo, 1);
          entries.splice(at, 0, received);
        } else if (echo < 0 && s.turnId === action.turnId) {
          entries.splice(at, 0, { id: clientUserMessageId, clientId: clientUserMessageId, kind: 'user', text,
            startedAtMs: sentAt, status: 'queued' });
          this.trimRecent(s);
        }
      }
      this.save(s, Math.floor(sentAt / 1000) * 1000);
      return;
    }
    if (action.type === 'interrupt') {
      if (s.turnId !== action.turnId || action.threadId !== undefined && action.threadId !== s.threadId)
        throw new Error('任务已结束或已切换');
      await this.rpc.request('turn/interrupt', { threadId: s.threadId, turnId: s.turnId });
      return;
    }
    if (action.type === 'send' && (s.turnId || s.approvals.length))
      throw new Error('请先完成或中断当前任务，或追加到本轮');
    if (action.threadId !== s.threadId) throw new Error('会话已切换，请确认后重新发送');
    if (s.threadId && s.historySnapshot) {
      const last = s.tasks.at(-1);
      await this.openThread(s.threadId, s, scope, action.access ?? this.workspaceAccess);
      if (last?.id !== s.tasks.at(-1)?.id || last?.status !== s.tasks.at(-1)?.status)
        throw new Error('另一端已更新此会话。请查看最新记录后重新提交。');
    }
    if (s.threadId && !s.model) throw new Error(s.notice);
    // 不指定覆盖项时总是允许 Codex 使用自身配置，包括未列在公共目录的自定义提供商。
    if (action.model || action.effort || action.serviceTier !== undefined) {
      const catalog = this.catalogs.get(cwd) ?? await this.models(cwd);
      const model = action.model || s.model || catalog.defaults?.model || catalog.models.find(m => m.isDefault)?.id;
      validateSelection(catalog, model ?? '', action.effort, action.serviceTier);
    }
    if (action.type === 'settings') {
      if (s.turnId && action.turnId !== s.turnId) throw new Error('目标轮次已改变，请重新选择设置。');
      const version = this.versions.get(s);
      try {
        await updateSettings(this.rpc, s, action, () => version === this.versions.get(s));
        this.deferred.delete(s);
      } catch (error) {
        // 只有明确的 Method not found 才允许沿用旧协议。配置不合法、组织限制、网络超时均原样返回。
        if ((error as { code?: number })?.code !== -32601) throw error;
        const next = { ...this.deferred.get(s), ...modelOptions(action), ...(action.access && { access: action.access }),
          ...(action.plan !== undefined && { plan: action.plan }) };
        this.deferred.set(s, next);
        applySettings(s, next);
        s.settingsNote = '当前执行端不支持在线更新，所选设置将在下轮提交。';
      }
      this.save(s, undefined, action.access);
      return;
    }
    if (scope && !scope.roots.includes(cwd) && (action.type !== 'goal' || action.objective !== null))
      throw new Error('此会话的执行目录已从工作区移除。请重新添加该目录或新建会话。');
    // 老窗口只会发送 readOnly 布尔值，false 必须继续表示工作区写入，不能悄悄提升为完全访问。
    const access = action.access ?? (action.type === 'goal' || action.readOnly === undefined ? undefined : action.readOnly ? 'readOnly' : 'ask');
    // 首先校验附件。路径错误、图片过大等原因不能留下一个空线程。
    const submission = action.type === 'send' ? await this.addMenu(scope).input(s.threadId, action.text,
      action.attachments, this.disabledPlugins.get(s), cwd) : undefined;
    const creating = !s.threadId;
    if (creating) {
      const initial = access ?? this.workspaceAccess;
      const result = await this.rpc.request<ThreadResult>('thread/start',
        startOptions(cwd, { ...modelOptions(action), access: initial }, scope?.roots));
      s.cwd = cwd;
      s.access = initial;
      this.bind(s, result, []);
      this.active = s;
      if (scope) s.history.push({ id: result.thread.id, updated: 0 });
      this.save(s, undefined, action.access);
    }
    const sentAt = Date.now();
    s.notice = '';
    const version = this.versions.get(s);
    // 新线程已在 thread/start 选择权限。不能在首轮覆盖服务器因组织策略而收紧的实际配置。
    const pending = this.deferred.get(s);
    const overrides = { ...pending, ...modelOptions(action), plan: action.plan ?? pending?.plan,
      access: creating ? undefined : access ?? pending?.access };
    if (action.type === 'goal') {
      // 用户点击“设置并启动”即可触发服务端自动执行，绝不能紧接着再发一轮或夹带输入框草稿。
      const params = { threadId: s.threadId, origin: 'user' };
      if (action.objective === null) {
        await this.rpc.request('thread/goal/clear', params);
        s.goal = undefined;
        return;
      }
      if (creating && (action.model || action.effort || action.serviceTier !== undefined || action.plan))
        await updateSettings(this.rpc, s, overrides, () => version === this.versions.get(s));
      const { goal } = await this.rpc.request<{ goal: NonNullable<State['goal']> }>('thread/goal/set',
        { ...params, objective: action.objective.trim(), status: 'active' });
      s.goal = goal;
      this.save(s, Math.floor(sentAt / 1000) * 1000);
      if (creating) void this.autoTitle(s, action.objective);
      return;
    }
    if (s.turnId || s.approvals.length) throw new Error('任务已启动，草稿已保留，请确认后追加。');
    const previousResult = s.autoResult;
    const { turn } = await this.rpc.request<{ turn: WireTurn }>('turn/start', {
      threadId: s.threadId, input: submission!.input, clientUserMessageId: randomUUID(),
      additionalContext: additionalContext(action.ide), ...turnOptions(s, overrides),
      ...(scope && { runtimeWorkspaceRoots: scope.roots }),
    });
    const started = turn.startedAt ?? s.tasks.find(task => task.id === turn.id)?.startedAt;
    this.deferred.delete(s);
    s.settingsNote = undefined;
    if (s.autoResult === previousResult) s.autoResult = undefined;
    if (version === this.versions.get(s)) applySettings(s, overrides);
    this.save(s, started ? started * 1000 : Math.floor(sentAt / 1000) * 1000);
    // stdout 同一批次可能先发出 started 甚至 completed，不能把完成的任务重置成运行中。
    if (!s.tasks.some(t => t.id === turn.id)) this.updateTurn(s, turn);
    if (s.turnId === turn.id) s.live = selection(s);
    if (creating) void this.autoTitle(s, action.text);
  }

  private updateTurn(s: State, turn: WireTurn) {
    let task = s.tasks.find(t => t.id === turn.id);
    if (!task) {
      task = taskFrom(turn);
      s.tasks.push(task);
    } else {
      task.status = turn.status;
      task.startedAt = turn.startedAt ?? task.startedAt;
      task.completedAt = turn.completedAt ?? task.completedAt;
      task.durationMs = turn.durationMs ?? task.durationMs;
      task.error = turn.error?.message;
      for (const item of turn.items ?? []) upsert(task, item);
    }
    if (turn.status === 'inProgress') {
      this.replies.clear(s);
      if (s.turnId !== turn.id) {
        this.retryNotices.delete(s);
        s.live = selection(s);
      }
      s.turnId = turn.id;
    } else {
      for (const e of task.entries) if (e.status === 'queued') e.status = 'unconfirmed';
      if (s.turnId === turn.id) {
        this.retryNotices.delete(s);
        s.turnId = null;
        s.live = undefined;
        if (!this.deferred.has(s)) s.settingsNote = undefined;
      }
      this.approvals.withdraw(s, turn.id);
      if (turn.status === 'completed' && task === s.tasks.at(-1)) this.replies.show(s, this.approvals.replyTimeout(s));
      this.prune();
    }
    this.trimRecent(s);
  }

  private trimRecent(s: State) {
    if (this.trim(s.tasks)) {
      s.earlierTurns = true;
      // 旧游标可能跳过刚从快照中移出的轮次。下一次，从当前会话头部重新分页。
      s.historyCursor = undefined;
    }
  }

  private trim(tasks: Task[], budget = 500000) {
    // 实时缓存只服务于重连，完整历史由 Codex 负责。长时间跑构建时也需要限制单个任务的输出。
    const removed = tasks.length > 40;
    if (removed) tasks.splice(0, tasks.length - 40);
    for (let n = tasks.length - 1; n >= 0; n--) {
      const entries = tasks[n].entries;
      for (let i = entries.length - 1; i >= 0; i--) {
        budget -= entries[i].text.length + (entries[i].output?.length ?? 0) + 100;
        if (budget < 0) {
          const last = n === tasks.length - 1;
          if (last) {
            const task = tasks[n];
            task.title ??= entries.find(e => e.kind === 'user')?.text.trim().slice(0, 120);
            task.earlierEntries = true;
            entries.splice(0, i + 1);
          }
          const previous = last ? n : n + 1;
          tasks.splice(0, previous);
          return removed || previous > 0;
        }
      }
    }
    return removed;
  }

  event(method: string, p: Params, id?: Id) {
    if (this.background.event(method, p, id)) return;
    if (this.loading?.events && p.threadId === this.loading.id) {
      this.loading.events.push([method, p, id]);
      return;
    }
    // 只按 threadId 路由。即使另一会话产生相同的 itemId 或 turnId，也不能混入当前对话。
    const s = p.threadId && this.threads.get(p.threadId);
    if (id === undefined && method === 'thread/name/updated' && s && p.threadId) {
      const title = threadTitle({ name: p.threadName });
      if (title) this.updateTitle(p.threadId, title);
      return;
    }
    if (!s || s.historySnapshot) {
      if (id !== undefined) this.rpc.unsupported(id, method);
      return;
    }
    if (id !== undefined) return this.approvals.receive(s, method, p, id);
    if (method === 'thread/goal/updated' && p.goal) {
      s.goal = p.goal;
      this.prune();
    } else if (method === 'thread/goal/cleared') {
      s.goal = undefined;
      this.prune();
    } else if (method === 'thread/settings/updated' && p.threadSettings?.model) {
      this.versions.set(s, (this.versions.get(s) ?? 0) + 1);
      s.access = accessFrom(p.threadSettings) ?? s.access;
      if (p.threadSettings.collaborationMode) s.plan = p.threadSettings.collaborationMode.mode === 'plan';
      if (p.threadSettings.disabledPluginIds) this.disabledPlugins.set(s, p.threadSettings.disabledPluginIds);
      s.model = p.threadSettings.model;
      s.effort = p.threadSettings.effort ?? undefined;
      s.serviceTier = normalizedTier(p.threadSettings.serviceTier);
    } else if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.modelContextWindow) {
      s.context = { used: p.tokenUsage.last.totalTokens, limit: p.tokenUsage.modelContextWindow };
    } else if (method === 'serverRequest/resolved') {
      this.approvals.withdraw(s, undefined, p.requestId);
      this.prune();
    } else if ((method === 'turn/started' || method === 'turn/completed') && p.turn) {
      this.updateTurn(s, p.turn);
    } else if (method === 'error') {
      if (s.turnId && p.turnId && p.turnId !== s.turnId) return;
      const text = p.error?.message ?? '未知错误';
      if (p.willRetry) {
        if (s.turnId) this.retryNotices.set(s, '模型响应正在重试，' + text);
      } else {
        this.retryNotices.delete(s);
        s.notice = text;
      }
    } else {
      const task = s.tasks.find(t => t.id === p.turnId);
      if (!task) return;
      if (p.turnId === s.turnId && this.retryNotices.has(s) && responseResumed(method, p))
        this.retryNotices.delete(s);
      if (method === 'turn/plan/updated') task.plan = p.plan;
      if ((method === 'item/started' || method === 'item/completed') && p.item) upsert(task, p.item);
      // 一次文件操作可能先上报占位记录，再发送补丁。按相同的 itemId 替换，避免计数翻倍。
      if (method === 'item/fileChange/patchUpdated' && p.itemId && p.changes) {
        const prior = task.entries.find(e => e.id === p.itemId);
        upsert(task, { type: 'fileChange', id: p.itemId, changes: p.changes, status: prior?.status ?? 'inProgress' });
      }
      if (p.itemId && p.delta && ['item/agentMessage/delta', 'item/commandExecution/outputDelta',
        'item/plan/delta'].includes(method)) {
        let e = task.entries.find(e => e.id === p.itemId);
        if (!e) {
          e = { id: p.itemId, kind: method.includes('commandExecution') ? 'command'
            : method.includes('plan') ? 'plan' : 'assistant', text: '' };
          task.entries.push(e);
        }
        if (e.kind === 'command') e.output = clipped((e.output ?? '') + p.delta, 16000);
        else e.text = clipped(e.text + p.delta);
      }
      this.trimRecent(s);
    }
  }
}
