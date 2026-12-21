import { randomUUID } from 'node:crypto';
import { AutoChoice, firstOption } from './autoChoice';
import { elicitation, formResult } from './elicitation';
import type { Action, Approval, AutoSelectMode, Decision, Id, Presence, Question, State } from './protocol';
import type { Params, Rpc } from './rpc';

interface Pending {
  id: Id;
  state: State;
  approval: Approval;
  permissions?: unknown;
  automatic: Decision;
  mode: AutoSelectMode | false;
  timed: boolean;
  decisions: unknown[];
  timer?: NodeJS.Timeout;
  selection?: AbortController;
}

/** 网页只能选择后台核对过的项。跨会话规则的完整内容由后台保存，界面不能自行拼装策略。
 * 本人确认绝不接受长期授权。未提供具体列表时，命令只保留本次允许与拒绝。 */
function approvalOptions(method: string, p: Params) {
  const permission = method === 'item/permissions/requestApproval';
  const choices = p.availableDecisions ?? (permission || method === 'item/fileChange/requestApproval'
    ? ['accept', 'acceptForSession', 'decline', ...(!permission ? ['cancel'] : [])] : ['accept', 'decline']);
  const options: NonNullable<Approval['options']> = [];
  const decisions: unknown[] = [];
  for (const value of Array.isArray(choices) ? choices : []) {
    if (value === 'accept') options.push({ label: permission ? '允许本轮' : '允许本次' });
    else if (value === 'decline') options.push({ label: '拒绝' });
    else if (value === 'cancel') options.push({ label: '取消任务' });
    else if (p.kind === 'humanCommand') continue;
    else if (value === 'acceptForSession') options.push({ label: '本会话允许', confirm: true });
    else if (value && typeof value === 'object' && !permission && 'acceptWithExecpolicyAmendment' in value)
      options.push({ label: '允许并保存命令规则', confirm: true, detail: JSON.stringify(value.acceptWithExecpolicyAmendment) });
    else if (value && typeof value === 'object' && !permission && 'applyNetworkPolicyAmendment' in value)
      options.push({ label: '应用网络规则', confirm: true, detail: JSON.stringify(value.applyNetworkPolicyAmendment) });
    else continue;
    decisions.push(value);
  }
  // 该版官方客户端即使只收到 cancel 也会提供 Deny。decline 仅拒绝这条命令，cancel 会中断整轮。
  // 此处只补拒绝，绝不能据此新增服务端未给出的允许、会话授权或持久化选项。
  if (method === 'item/commandExecution/requestApproval' && decisions.includes('cancel') && !decisions.includes('decline')) {
    const index = decisions.indexOf('cancel');
    decisions.splice(index, 0, 'decline');
    options.splice(index, 0, { label: '拒绝' });
  }
  return { decisions, options };
}

function recommended(q: Question) {
  // 关闭模型选择或模型不可用时的后备选项。多题混合时只回答有默认项的题。
  if (q.isSecret) return null;
  const options = q.options?.filter(o => o.label?.trim());
  const pick = options?.find(o => /(?:^|[（(\[【])\s*(推荐|默认|recommended|default)\s*(?:[）)\]】:：]|$)/i.test(o.label))
    ?? options?.[0];
  return pick?.label ?? null;
}

function submissionLabel(answers: (string | null)[], first = false) {
  const count = answers.filter(Boolean).length;
  if (!count) return '跳过';
  return (first ? '自动提交第 1 项' : '提交默认选项') + (count < answers.length ? '，跳过其余问题' : '');
}

/** 所有线程和窗口共享一个请求表。计时、人工提交、服务端撤回、关窗分别竞争同一令牌。
 *  每次先移除令牌并取消定时器，再下发一次 RPC 回复，任何迟到的事件都无法再次放行。
 */
export class Approvals {
  private readonly pending = new Map<string, Pending>();
  private settings: Presence = { type: 'presence', visible: false, timeoutSeconds: 10, decision: 'decline' };
  private viewers?: ReadonlyMap<State, Presence>;
  readonly model: AutoChoice;

  constructor(private readonly rpc: Rpc, private readonly changed: () => void) {
    this.model = new AutoChoice(rpc);
  }

  get automatic() { return this.settings.approvalMode === 'automatic'; }

  private visible(s: State) {
    return this.viewers?.has(s) ?? this.settings.visible;
  }

  replyTimeout(s: State): { delay: number; mode: AutoSelectMode } | undefined {
    const settings = this.viewers?.get(s) ?? this.settings;
    if (s.shared || settings.approvalMode !== 'automatic' || settings.autoSelect === false) return;
    return this.visible(s) ? { delay: settings.timeoutSeconds * 1000, mode: settings.autoSelectMode ?? 'first' }
      : { delay: 0, mode: 'first' };
  }

  // 普通审批仍沿用工程级可见性，选择题只等待能看到当前会话的人。
  private canWait(r: Pending) {
    return r.approval.questions ? this.visible(r.state) : this.settings.visible;
  }

  presence(settings?: Presence, viewers?: ReadonlyMap<State, Presence>) {
    const before = this.automatic;
    this.settings = settings ?? { ...this.settings, visible: false };
    this.viewers = viewers;
    if (before !== this.automatic) this.changed();
    for (const r of this.pending.values()) if (r.timed && !this.canWait(r)) this.resolveDefault(r);
  }

  edit(s: State, token: string) {
    const r = this.pending.get(token);
    if (!r || r.state !== s || !r.approval.questions || r.approval.editing) return;
    clearTimeout(r.timer);
    r.selection?.abort();
    r.approval.editing = true;
    r.approval.choosing = false;
    r.approval.deadline = undefined;
  }

  private remove(r: Pending) {
    clearTimeout(r.timer);
    r.selection?.abort();
    this.pending.delete(r.approval.token);
    r.state.approvals = r.state.approvals.filter(a => a !== r.approval);
  }

  withdraw(s: State, turnId?: string, requestId?: Id) {
    for (const r of this.pending.values()) {
      if (r.state === s && (r.approval.turnId === turnId || r.id === requestId)) this.remove(r);
    }
  }

  private respond(r: Pending, result: object) {
    this.remove(r);
    this.rpc.reply(r.id, result);
  }

  private decide(r: Pending, decision: unknown) {
    if (!r.decisions.includes(decision)) throw new Error('服务端未提供此审批选项');
    this.respond(r, r.permissions !== undefined
      ? { permissions: decision === 'accept' || decision === 'acceptForSession' ? r.permissions : {},
        scope: decision === 'acceptForSession' ? 'session' : 'turn' }
      : { decision });
  }

  private async choose(r: Pending) {
    const a = r.approval;
    if (!a.questions || !this.pending.has(a.token)) return;
    r.selection = new AbortController();
    a.choosing = true;
    a.deadline = undefined;
    this.changed();
    const values = await this.model.choose(r.state, a.questions, r.selection.signal, 'submit').catch(() => undefined);
    // 人工回答、另一端处理、撤回或中断均可在模型返回前使请求失效。
    if (!r.selection.signal.aborted && this.pending.has(a.token)) this.resolveDefault(r, values);
  }

  private resolveDefault(r: Pending, choices?: (string | null)[]) {
    const a = r.approval;
    if (!this.pending.has(a.token)) return;
    const visible = this.canWait(r);
    let label = a.defaultLabel;
    if (a.questions) {
      const first = r.mode === 'first' || (!visible && r.mode === 'model');
      const values = first ? a.questions.map(firstOption) : choices ?? a.defaultAnswers ?? [];
      const answers = Object.fromEntries(a.questions.flatMap((q, i) => {
        const value = values[i];
        return value ? [[q.id, { answers: [value] }]] : [];
      }));
      const chosen = values.filter(Boolean);
      if (first && chosen.length) label = '已提交第 1 项 · ' + chosen.join('、').slice(0, 180)
        + (chosen.length < a.questions.length ? '，跳过其余问题' : '');
      else if (choices) label = chosen.length ? 'ChatGPT 已选 · ' + chosen.join('、').slice(0, 180) : 'ChatGPT 已跳过';
      else label = (r.selection ? '模型不可用，' : '') + submissionLabel(values);
      this.respond(r, { answers });
    } else this.decide(r, r.automatic);
    r.state.autoResult = (visible ? '等待超时' : '无可见工作台') + ' · ' + a.title + ' · ' + label;
    this.changed();
  }

  act(s: State, action: Extract<Action, { type: 'answer' | 'decide' | 'elicit' | 'approvalOption' }>) {
    const r = this.pending.get(action.token);
    if (!r || r.state !== s) throw new Error('请求已处理、已切换或已失效');
    const questions = r.approval.questions;
    if (action.type === 'elicit') {
      if (!r.approval.form) throw new Error('该请求不是表单');
      return this.respond(r, formResult(r.approval.form, action.action, action.values));
    }
    if (r.approval.form) throw new Error('请通过原表单操作');
    if (action.type === 'approvalOption') {
      if (!r.approval.options?.[action.index]) throw new Error('审批选项无效');
      return this.decide(r, r.decisions[action.index]);
    }
    if (action.type === 'decide') {
      if (questions) throw new Error('该请求需要回答问题');
      return this.decide(r, action.decision);
    }
    if (!questions) throw new Error('该请求需要审批');
    const values = action.answers;
    if (values && values.length !== questions.length) throw new Error('请逐一回答问题');
    const answers = values ? Object.fromEntries(questions.map((q, i) => {
      const value = values[i];
      if (!value?.trim() || (q.options?.length && !q.isOther && !q.options.some(o => o.label === value)))
        throw new Error('请完成所有问题并选择有效选项');
      return [q.id, { answers: [value] }];
    })) : {};
    this.respond(r, { answers });
  }

  receive(s: State, method: string, p: Params, id: Id) {
    // 重连重放可能再次送达已有请求。保持原有令牌、截止时间和其他窗口已填写的表单。
    for (const r of this.pending.values()) if (r.state === s && r.id === id) return;
    const task = s.tasks.find(t => t.id === p.turnId && t.status === 'inProgress');
    const item = task?.entries.find(e => e.id === p.itemId);
    const a: Approval = { token: randomUUID(), title: '', detail: '', reason: p.reason ?? '', turnId: p.turnId ?? '' };
    const settings = method === 'item/tool/requestUserInput' ? this.viewers?.get(s) ?? this.settings : this.settings;
    const timed = !s.shared && settings.approvalMode === 'automatic' && method !== 'mcpServer/elicitation/request';
    const mode = !timed || settings.autoSelect === false ? false : settings.autoSelectMode ?? 'first';
    let permissions: unknown;
    switch (method) {
      case 'mcpServer/elicitation/request':
        a.form = elicitation(p);
        a.title = 'MCP · ' + (p.serverName || '工具请求');
        a.reason = p.message ?? '';
        if (a.form.officialOnly) a.detail = s.shared
          ? '此请求需要官方界面的专用控件，请在官方 Codex 侧栏打开同一会话处理。'
          : '独立工作台无法完成此专用请求。可拒绝或取消后，在官方 Codex 侧栏重新发起。';
        break;
      case 'item/tool/requestUserInput': {
        if (!task || !p.questions?.length || p.questions.length > 32) {
          if (s.shared) { s.notice = '无法核对提问，请在官方侧栏处理。'; return; }
          return this.rpc.reply(id, { answers: {} });
        }
        a.title = '回答问题';
        a.questions = p.questions;
        if (!timed) break;
        a.defaultAnswers = p.questions.map(mode === 'first' ? firstOption : recommended);
        a.autoSelect = !!mode && a.defaultAnswers.some(Boolean);
        a.defaultLabel = submissionLabel(a.defaultAnswers, mode === 'first');
        break;
      }
      case 'item/commandExecution/requestApproval': {
        a.title = p.kind === 'humanCommand' ? '需要本人确认' : p.kind === 'writeStdin' ? '向终端输入'
          : p.networkApprovalContext ? '网络访问' : '执行命令';
        const command = (p.command ?? (item?.kind === 'command' ? item.text : '')).trim();
        a.detail = !command && !p.networkApprovalContext ? '' : [p.cwd, command,
          p.networkApprovalContext && JSON.stringify(p.networkApprovalContext),
          p.additionalPermissions && JSON.stringify(p.additionalPermissions)].filter(Boolean).join('\n');
        break;
      }
      case 'item/fileChange/requestApproval':
        a.title = '修改文件';
        a.detail = item?.kind === 'files' && item.output && !item.output.startsWith('…（前文已折叠）')
          ? [p.grantRoot, item.output].filter(Boolean).join('\n') : '';
        break;
      case 'item/permissions/requestApproval':
        a.title = '申请额外权限';
        permissions = p.permissions ?? {};
        a.detail = JSON.stringify(permissions, null, 2);
        break;
      default:
        if (!s.shared) this.rpc.unsupported(id, method);
        s.notice = '当前版本无法处理请求 ' + method + (s.shared ? '，请在官方侧栏处理。' : '');
        return;
    }
    // MCP 提问可能不属于某轮，服务端以 requestId 而非 turnId 标识它。
    if (!a.form && (!task || (!a.questions && !a.detail.trim()))) {
      if (s.shared) { s.notice = '审批缺少有效的任务或操作详情，请在官方侧栏处理。'; return; }
      this.rpc.reply(id, permissions !== undefined ? { permissions: {}, scope: 'turn' } : { decision: 'decline' });
      s.notice = '审批缺少有效的任务或操作详情，已拒绝。';
      return;
    }
    // humanCommand 是 App Server 明确要求本人确认的请求。即使处于完全访问，也不自动代签。
    const { options, decisions } = a.questions || a.form ? { options: undefined, decisions: [] as unknown[] } : approvalOptions(method, p);
    if (options && !options.length) {
      // 服务端没有给出可识别的决定。共享时不可替官方窗口回复，独立时返回协议错误。
      if (!s.shared) this.rpc.unsupported(id, method);
      s.notice = s.shared ? '没有可用的审批选项，请在官方侧栏处理。' : '执行端未提供可识别的审批选项。';
      return;
    }
    a.options = options;
    a.canAccept = decisions.includes('accept');
    const automatic = a.canAccept && p.kind !== 'humanCommand' ? settings.decision : 'decline';
    const r: Pending = { id, state: s, approval: a, permissions, automatic, mode, decisions,
      timed: timed && (!!a.questions || decisions.includes(automatic)) };
    this.pending.set(a.token, r);
    if (!r.timed) {
      // 官方扩展固定等待 90 秒后跳过非阻塞工具问题。阻塞问题和权限申请必须保持待处理。
      // MCP 只遵循协议明确给出的自动拒绝期限，绝不能用超时批准表单或执行授权。
      s.approvals.push(a);
      const timeout = a.questions && p.isBlocking !== true ? 90000
        : a.form && !a.form.officialOnly ? p._meta?.autoResolutionMs : undefined;
      if (timeout && Number.isInteger(timeout) && timeout >= 5000 && timeout <= 300000) {
        a.deadline = Date.now() + timeout;
        a.defaultLabel = a.questions ? '跳过，不代选' : '拒绝本次';
        r.timer = setTimeout(() => {
          if (!this.pending.has(a.token)) return;
          this.respond(r, a.form ? formResult(a.form, 'decline') : { answers: {} });
          s.autoResult = '等待超时 · ' + a.title + ' · ' + a.defaultLabel;
          this.changed();
        }, timeout);
        r.timer.unref();
      }
      return;
    }
    a.defaultLabel ??= automatic === 'accept' ? '允许本次' : '拒绝本次';
    if (!this.canWait(r)) return this.resolveDefault(r);
    const choose = r.mode === 'model' && a.autoSelect;
    if (choose) a.defaultLabel = '由 ChatGPT 自动选择';
    const delay = settings.timeoutSeconds * 1000;
    a.deadline = Date.now() + delay;
    s.approvals.push(a);
    r.timer = setTimeout(() => choose ? this.choose(r) : this.resolveDefault(r), delay);
    r.timer.unref();
  }
}
