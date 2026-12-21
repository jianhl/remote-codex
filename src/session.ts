import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import { additionalContext } from './ideContext';
import { Approvals } from './approvals';
import { Replies } from './replies';
import { Additions, files } from './additions';
import { accessFrom, applySettings, modelOptions, selection, startOptions, turnOptions, updateSettings } from './settings';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { message, version, type Action, type Answer, type Entry, type Id, type Project, type Query,
  type Presence, type Settings, type State, type Task } from './protocol';
import type { Params, Rpc, WireAccess, WireItem, WireTurn } from './rpc';
import { History, submittedAt } from './history';
import { readUsage, type Usage } from './usage';
import { normalizedTier, readModels, validateSelection } from './models';
import { readProjectImage } from './images';
import { workspaceText } from './comparison';

interface ThreadResult extends WireAccess {
  collaborationMode?: { mode: string } | null;
  disabledPluginIds?: string[];
  model: string;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  thread: { id: string; cwd: string; turns?: WireTurn[] };
}

function clipped(text: string, max = 48000) {
  return text.length > max ? '…（前文已折叠）\n' + text.slice(-max) : text;
}

/** 历史和实时事件共用同一套展示规则，防止重启后角色、命令输出或文件差异丢失。 */
function entry(item: WireItem): Entry | undefined {
  const { id, status } = item;
  switch (item.type) {
    case 'userMessage': return { id, kind: 'user', clientId: item.clientId ?? undefined,
      startedAtMs: item.startedAtMs ?? undefined, text: clipped((item.content ?? [])
      .filter(x => x.type === 'text').map(x => x.text).join('\n')) };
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
      id, kind: 'tool', status, text: [item.server, item.tool].filter(Boolean).join(' / '),
    };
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
  // completed 携带最终全文，替换增量拼出的临时版本，不能再次追加。
  if (i >= 0) task.entries[i] = next;
  else task.entries.push(next);
}

function taskFrom(turn: WireTurn): Task {
  const task: Task = { id: turn.id, startedAt: turn.startedAt, completedAt: turn.completedAt,
    durationMs: turn.durationMs, status: turn.status, error: turn.error?.message, entries: [] };
  for (const item of turn.items ?? []) upsert(task, item);
  return task;
}

/** 一个工程共用 App Server 和提交索引，每个线程独立保存运行状态。
 *  客户端在接入时关注最近打开的会话。之后切换只改变本连接，其他窗口仍能跟踪原来的任务。
 */
export class Session {
  private active: State;
  get state() { return this.active; }
  private readonly views = new Map<object, State>();
  private readonly presences = new Map<object, Presence>();
  private readonly threads = new Map<string, State>();
  readonly approvals: Approvals;
  private readonly replies: Replies;
  private readonly discovered = new Map<string, string>();
  private readonly projects = new Set<string>();
  private readingUsage?: Promise<Usage>;
  private catalog?: Awaited<ReturnType<typeof readModels>>;
  private readingModels?: ReturnType<typeof readModels>;
  // 有些 App Server 在 turn/start 的响应前就已通知实际生效的设置，后来的确认不能覆盖它。
  private readonly versions = new WeakMap<State, number>();
  private readonly deferred = new WeakMap<State, Settings>();
  private readonly history: History;
  private readonly additions: Additions;
  private readonly disabledPlugins = new WeakMap<State, string[]>();
  // 读历史期间仍可能收到当前线程的消息。等快照就绪后再合并，避免以历史覆盖最新状态。
  private loading?: { id: string; events: [string, Params, Id?][] };

  constructor(private readonly rpc: Rpc, cwd: string, private readonly index: string, codexPid?: number,
    private readonly shared = false, changed = () => {}) {
    this.history = new History(rpc);
    this.additions = new Additions(rpc, cwd);
    this.approvals = new Approvals(rpc, changed);
    this.replies = new Replies(this.approvals.model, changed);
    this.active = this.blank(cwd, codexPid);
    this.active.ready = false;
  }

  private blank(cwd: string, codexPid?: number, history: State['history'] = []): State {
    return { cwd, pid: process.pid, agentVersion: version, codexPid, shared: this.shared, executionHost: process.env.WSL_DISTRO_NAME || hostname(),
      history, ready: true, threadId: null, turnId: null,
      supportsOfficialProtocol: true, supportsUsage: true, supportsSubmissionTime: true, supportsSteer: true, supportsSettings: true, supportsAdd: true,
      supportsImages: true, supportsChangeText: true, supportsQuestionCards: true, supportsFirstChoice: true, supportsServiceTier: true,
      access: 'inherit', model: '', tasks: [], approvals: [], notice: '' };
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
    const manual = this.shared || [...this.presences.values()].some(p => p.approvalMode !== 'automatic');
    let last: Presence | undefined;
    for (const [client, settings] of this.presences) {
      const effective: Presence = manual ? { ...settings, approvalMode: 'official' } : settings;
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
    if (this.presences.delete(client)) this.refreshPresence();
    this.prune();
  }

  /** 冷会话可用历史重新加载。正在运行、等待答复或有窗口浏览的线程始终保留，避免重复 resume。 */
  private prune() {
    const watched = new Set(this.views.values());
    for (const [id, s] of this.threads) {
      if (s === this.active || watched.has(s) || s.turnId || s.goal?.status === 'active' || s.approvals.length || this.deferred.has(s)) continue;
      if (!this.shared && this.threads.size <= 12) break;
      this.replies.clear(s);
      this.threads.delete(id);
      if (this.shared) void this.rpc.request('thread/unsubscribe', { threadId: id }).catch(() => {});
    }
  }

  snapshot(client: object): State {
    const s = this.views.get(client) ?? this.active;
    const running: NonNullable<State['running']> = [];
    for (const [id, thread] of this.threads) {
      if (!thread.turnId && !thread.approvals.length && thread.goal?.status !== 'active') continue;
      const first = thread.tasks[0]?.entries.find(e => e.kind === 'user');
      const a = thread.approvals[0];
      running.push({ id, title: first?.text.trim().slice(0, 100) || '正在执行的会话',
        pending: a && (a.questions ? 'question' : 'approval'), deadline: a?.deadline });
    }
    return { ...s, ready: this.active.ready, automaticApprovals: !this.shared && this.approvals.automatic, connections: this.views.size, running, serverTime: Date.now() };
  }

  async restore(alternate?: string) {
    // 同一执行用户、工程和 CODEX_HOME 切换入口时，读取最近使用的索引。仍需在 resume 前核对真实目录。
    const index = alternate && existsSync(alternate) && (!existsSync(this.index) ||
      statSync(alternate).mtimeMs > statSync(this.index).mtimeMs) ? alternate : this.index;
    if (existsSync(index)) {
      const data = JSON.parse(readFileSync(index, 'utf8'));
      if (data.cwd !== this.state.cwd || !Array.isArray(data.history)) throw new Error('项目绑定损坏或路径不匹配');
      // 旧索引的时间可能是一次点击。保留归属关系，但绝不将这样的时间用作提交时间。
      this.state.history = data.submissionTimes ? data.history : data.history.map(({ id }: { id: string }) => ({ id, updated: 0 }));
      if (data.active) {
        // 上次打开的外部 CLI 会话未必在本地发送过消息。恢复仍须通过 thread/read 校验所属目录。
        this.discovered.set(data.active, this.state.cwd);
        try { await this.resume(data.active, this.active); }
        catch (error) {
          // 保留原 ID，禁止下一条消息在用户不知情时落入一个新的空线程。
          this.state.threadId = data.active;
          this.state.notice = '恢复失败，请从会话菜单重试或新建会话。' + message(error);
        }
      }
    }
    this.state.ready = true;
  }

  private save(s: State, submitted?: number) {
    const { cwd, threadId, history } = s;
    // 原地维护共享的提交索引。切换和修改设置不改变排序，追加只更新其所属线程。
    if (threadId && submitted) {
      const i = history.findIndex(x => x.id === threadId);
      if (i !== -1) history.splice(i, 1);
      history.unshift({ id: threadId, updated: submitted });
    }
    const data = { cwd, active: this.active.threadId, submissionTimes: true, history };
    // 先写临时文件，再在同一文件系统内原子替换。索引里不另存对话、审批内容或密钥。
    writeFileSync(this.index + '.tmp', JSON.stringify(data), { mode: 0o600 });
    renameSync(this.index + '.tmp', this.index);
  }

  private bind(s: State, result: ThreadResult, turns: WireTurn[]) {
    if (result.thread.cwd !== s.cwd) throw new Error('Codex 返回的线程目录与当前项目不一致');
    s.model = result.model;
    s.effort = result.reasoningEffort ?? undefined;
    s.serviceTier = normalizedTier(result.serviceTier);
    s.access = accessFrom(result) ?? s.access;
    s.plan = result.collaborationMode?.mode === 'plan';
    this.disabledPlugins.set(s, result.disabledPluginIds ?? []);
    s.threadId = result.thread.id;
    s.tasks = turns.slice(-40).map(taskFrom);
    s.turnId = s.tasks.findLast(t => t.status === 'inProgress')?.id ?? null;
    s.live = s.turnId ? selection(s) : undefined;
    s.notice = '';
    this.threads.set(s.threadId, s);
    this.trim(s.tasks);
    this.replies.show(s);
  }

  /** 全局视图按目录聚合。只把路径、工程名、时间和本页计数发给请求窗口，不广播其他工程的消息。 */
  private async projectPage(cursor: string | null): Promise<Answer> {
    const groups = new Map<string, Project>();
    const add = (cwd: string, time: number, count: number, name?: string) => {
      if (!cwd || !isAbsolute(cwd)) return;
      this.projects.add(cwd);
      const row = groups.get(cwd) ?? { cwd, name: name || basename(cwd) || cwd, count: 0, updated: 0 };
      row.count += count;
      row.updated = Math.max(row.updated, time);
      groups.set(cwd, row);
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
      add(this.state.cwd, 0, 0);
    }
    const page = await this.history.list(cursor);
    for (const thread of page.data) add(thread.cwd, submittedAt(thread), 1);
    return { type: 'projects', projects: [...groups.values()], next: page.nextCursor };
  }

  /** 默认严格限制当前目录。全局模式只接受全局列表实际发现的目录，不能用前缀代替相等判断。 */
  async query(query: Query): Promise<Answer> {
    const s = this.state;
    if (!s.ready) throw new Error('服务还在初始化');
    if (query.type === 'usage') {
      // 多个窗口恰好同时打开时合并请求，完成后立即释放，下一次刷新始终读取新数据。
      this.readingUsage ??= readUsage(this.rpc).finally(() => { this.readingUsage = undefined; });
      return this.readingUsage;
    }
    if (query.type === 'image') return readProjectImage(s.cwd, query.source);
    if (query.type === 'changeText') {
      const text = await workspaceText(s.cwd, query.path);
      if (text === undefined) throw new Error('映射窗口只能读取不超过 2 MiB 的 UTF-8 文本，请在远程工程中打开文件。');
      return { type: 'changeText', text };
    }
    if (query.type === 'files') return files(this.rpc, s.cwd, query);
    if (query.type === 'plugins' || query.type === 'apps') {
      const thread = query.threadId ? this.threads.get(query.threadId) : undefined;
      if (query.threadId && !thread) throw new Error('会话已切换，请重新打开添加菜单。');
      const result = await this.additions.catalog(query);
      const disabled = thread && this.disabledPlugins.get(thread);
      return query.type === 'plugins' && disabled?.length
        ? { ...result, items: result.items.filter(x => !disabled.includes(x.id)) } : result;
    }
    if (query.type === 'models') return this.models();
    if (query.type === 'projects') return this.projectPage(query.cursor);
    const cwd = query.project ?? s.cwd;
    if (cwd !== s.cwd && !this.projects.has(cwd)) throw new Error('请先从全部工程选择目录');
    if (query.type === 'browse') {
      const page = await this.history.browse(cwd, query.cursor, query.find);
      for (const row of page.rows) this.discovered.set(row.id, cwd);
      return page;
    }
    const threadId = query.threadId;
    // 正在生成的这一轮可能还未刷盘。只在预览运行中会话的第一页时取实时快照。
    const live = this.threads.get(threadId);
    if (!query.cursor && cwd === s.cwd && live?.turnId)
      return { type: 'preview', cwd, threadId, tasks: live.tasks, next: null };
    await this.checkProject(threadId, cwd);
    const page = await this.turns(threadId, query.cursor);
    const tasks = page.data.map(taskFrom);
    this.trim(tasks);
    return { type: 'preview', cwd, threadId, tasks, next: page.nextCursor ?? null };
  }

  private models() {
    this.readingModels ??= readModels(this.rpc, this.state.cwd)
      .then(result => this.catalog = result)
      .finally(() => { this.readingModels = undefined; });
    return this.readingModels;
  }

  private async checkProject(id: string, cwd = this.state.cwd) {
    if (this.discovered.get(id) !== cwd && !(cwd === this.state.cwd && this.state.history.some(t => t.id === id)))
      throw new Error('不属于本项目的会话');
    // resume 的 cwd 是运行配置覆盖项，不能用它判断原始归属。必须先只读检查真实元数据。
    const { thread } = await this.rpc.request<ThreadResult>('thread/read', { threadId: id, includeTurns: false });
    if (thread.id !== id || thread.cwd !== cwd) throw new Error('会话目录与当前工程不一致');
  }

  private async turns(threadId: string, cursor?: string | null) {
    // 服务按从新到旧分页，每页内按自然阅读顺序显示。下一页的游标由服务端产生，前端不推算偏移量。
    const page = await this.rpc.request<{ data: WireTurn[]; nextCursor?: string | null }>('thread/turns/list',
      { threadId, sortDirection: 'desc', itemsView: 'full', limit: 40, cursor });
    page.data.reverse();
    return page;
  }
  private async resume(id: string, s: State) {
    await this.checkProject(id);
    s.access = 'custom';
    this.loading = { id, events: [] };
    try {
      const result = await this.rpc.request<ThreadResult>('thread/resume',
        // 只订阅既有线程，不把旧索引里记录的权限或模型写回 Codex。
        { threadId: id, excludeTurns: true });
      if (result.thread.id !== id) throw new Error('返回的会话 ID 不匹配');
      // 旧版或关闭目标功能的执行端仍可打开历史。加载过程中到达的目标通知会在 finally 里覆盖旧值。
      const [turns, goal] = await Promise.all([this.turns(id),
        this.rpc.request<{ goal: State['goal'] | null }>('thread/goal/get', { threadId: id }, 5000).catch(() => undefined)]);
      this.bind(s, result, turns.data);
      s.goal = goal?.goal ?? undefined;
    } finally {
      const queued = this.loading.events;
      this.loading = undefined;
      for (const event of queued) this.event(...event);
    }
  }

  async act(action: Action, client?: object) {
    const s = client ? this.views.get(client) : this.active;
    if (!s || !s.ready) throw new Error('服务还在初始化或窗口已断开');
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
      if ([...this.threads.values()].some(t => t.turnId || t.approvals.length || t.goal?.status === 'active'))
        throw new Error('请先完成或中断当前工程的所有任务');
      return;
    }
    if (action.type === 'switch') {
      const id = action.threadId;
      const cached = id ? this.threads.get(id) : undefined;
      const next = cached ?? this.blank(s.cwd, s.codexPid, s.history);
      if (id && !cached) await this.resume(id, next);
      if (client && this.views.has(client)) this.views.set(client, next);
      this.active = next;
      if (client && this.presences.get(client)?.visible) this.refreshPresence();
      this.save(next);
      this.prune();
      return;
    }
    if (action.type === 'steer') {
      // 追加到指定轮次，不能借机变更原任务的审批方式或沙箱。
      if (s.threadId !== action.threadId || s.turnId !== action.turnId)
        throw new Error('目标任务已结束或已切换，追加内容已保留，请确认后重新提交。');
      const sentAt = Date.now();
      const task = s.tasks.find(t => t.id === action.turnId);
      const previous = new Set(task?.entries.map(e => e.id));
      const clientUserMessageId = randomUUID();
      const { text, input } = await this.additions.input(s.threadId, action.text, action.attachments, this.disabledPlugins.get(s));
      await this.rpc.request('turn/steer', { threadId: action.threadId, expectedTurnId: action.turnId,
        clientUserMessageId, input, additionalContext: additionalContext(action.ide) });
      // steer 确认和 userMessage 可能任意顺序抵达。等待模型接收时也要让各窗口看到已提交的补充。
      if (task && s.turnId === action.turnId && !task.entries.some(e => e.kind === 'user' && !previous.has(e.id)
        && (e.clientId ? e.clientId === clientUserMessageId : e.text === text))) {
        task.entries.push({ id: clientUserMessageId, clientId: clientUserMessageId, kind: 'user', text,
          startedAtMs: sentAt, status: 'queued' });
        this.trim(s.tasks);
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
    if (s.threadId && !s.model) throw new Error(s.notice);
    // 不指定覆盖项时总是允许 Codex 使用自身配置，包括未列在公共目录的自定义提供商。
    if (action.model || action.effort || action.serviceTier !== undefined) {
      const catalog = this.catalog ?? await this.models();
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
      this.save(s);
      return;
    }
    // 老窗口只会发送 readOnly 布尔值，false 必须继续表示工作区写入，不能悄悄提升为完全访问。
    const access = action.access ?? (action.type === 'goal' || action.readOnly === undefined ? undefined : action.readOnly ? 'readOnly' : 'ask');
    // 首先校验附件。路径错误、图片过大等原因不能留下一个空线程。
    const submission = action.type === 'send' ? await this.additions.input(s.threadId, action.text,
      action.attachments, this.disabledPlugins.get(s)) : undefined;
    const creating = !s.threadId;
    if (creating) {
      const result = await this.rpc.request<ThreadResult>('thread/start', startOptions(s.cwd, { ...modelOptions(action), access }));
      s.access = access ?? 'inherit';
      this.bind(s, result, []);
      this.active = s;
      this.save(s);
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
      return;
    }
    if (s.turnId || s.approvals.length) throw new Error('任务已启动，草稿已保留，请确认后追加。');
    const previousResult = s.autoResult;
    const { turn } = await this.rpc.request<{ turn: WireTurn }>('turn/start', {
      threadId: s.threadId, input: submission!.input, clientUserMessageId: randomUUID(),
      additionalContext: additionalContext(action.ide), ...turnOptions(s, overrides),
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
      if (s.turnId !== turn.id) s.live = selection(s);
      s.turnId = turn.id;
    } else {
      for (const e of task.entries) if (e.status === 'queued') e.status = 'unconfirmed';
      if (s.turnId === turn.id) {
        s.turnId = null;
        s.live = undefined;
        if (!this.deferred.has(s)) s.settingsNote = undefined;
      }
      this.approvals.withdraw(s, turn.id);
      if (turn.status === 'completed' && task === s.tasks.at(-1)) this.replies.show(s, this.approvals.replyTimeout(s));
      this.prune();
    }
    this.trim(s.tasks);
  }

  private trim(tasks: Task[]) {
    // 实时缓存只服务于重连，完整历史由 Codex 负责。长时间跑构建时也需要限制单个任务的输出。
    if (tasks.length > 40) tasks.splice(0, tasks.length - 40);
    let budget = 500000;
    for (let n = tasks.length - 1; n >= 0; n--) {
      const entries = tasks[n].entries;
      for (let i = entries.length - 1; i >= 0; i--) {
        budget -= entries[i].text.length + (entries[i].output?.length ?? 0) + 100;
        if (budget < 0) {
          if (n === tasks.length - 1) entries.splice(0, i + 1);
          tasks.splice(0, n === tasks.length - 1 ? n : n + 1);
          return;
        }
      }
    }
  }

  event(method: string, p: Params, id?: Id) {
    if (this.approvals.model.event(method, p, id)) return;
    if (this.loading && p.threadId === this.loading.id) {
      this.loading.events.push([method, p, id]);
      return;
    }
    // 只按 threadId 路由。即使另一会话产生相同的 itemId 或 turnId，也不能混入当前对话。
    const s = p.threadId && this.threads.get(p.threadId);
    if (!s) {
      // 共享后台上的其他线程有自己的订阅者。不能抢答或拒绝其他窗口的 RPC。
      if (id !== undefined && !this.shared) this.rpc.unsupported(id, method);
      return;
    }
    if (id !== undefined) return this.approvals.receive(s, method, p, id);
    if (method === 'thread/goal/updated' && p.goal) {
      s.goal = p.goal;
    } else if (method === 'thread/goal/cleared') {
      s.goal = undefined;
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
    } else if ((method === 'turn/started' || method === 'turn/completed') && p.turn) {
      this.updateTurn(s, p.turn);
    } else if (method === 'error') {
      s.notice = (p.willRetry ? '正在重试，' : '') + (p.error?.message ?? '未知错误');
    } else {
      const task = s.tasks.find(t => t.id === p.turnId);
      if (!task) return;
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
      this.trim(s.tasks);
    }
  }
}
