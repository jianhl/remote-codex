import { randomUUID } from 'node:crypto';
import { AutoChoice } from './autoChoice';
import type { Action, Approval, Decision, Id, Presence, Question, State } from './protocol';
import type { Params, Rpc } from './rpc';

interface Pending {
  id: Id;
  state: State;
  approval: Approval;
  permissions?: unknown;
  automatic: Decision;
  timer?: NodeJS.Timeout;
  selection?: AbortController;
}

function recommended(q: Question) {
  // 关闭模型选择或模型不可用时的后备选项。多题混合时只回答有默认项的题。
  if (q.isSecret) return null;
  const options = q.options?.filter(o => o.label?.trim());
  const pick = options?.find(o => /(?:^|[（(\[【])\s*(推荐|默认|recommended|default)\s*(?:[）)\]】:：]|$)/i.test(o.label))
    ?? options?.[0];
  return pick?.label ?? null;
}

/** 所有线程和窗口共享一个请求表。计时、人工提交、服务端撤回、关窗分别竞争同一令牌。
 *  每次先移除令牌并取消定时器，再下发一次 RPC 回复，任何迟到的事件都无法再次放行。
 */
export class Approvals {
  private readonly pending = new Map<string, Pending>();
  private visible = false;
  private seconds = 10;
  private decision: Decision = 'accept';
  private autoSelect = true;
  readonly model: AutoChoice;

  constructor(private readonly rpc: Rpc, private readonly changed: () => void) {
    this.model = new AutoChoice(rpc);
  }

  get suggestionDelay() {
    return this.visible && this.autoSelect ? this.seconds * 1000 : undefined;
  }

  presence(settings?: Presence) {
    this.visible = !!settings?.visible;
    if (settings) {
      this.seconds = settings.timeoutSeconds;
      this.decision = settings.decision;
      this.autoSelect = settings.autoSelect !== false;
    }
    if (!this.visible) for (const request of this.pending.values()) {
      if (!request.selection) this.resolveDefault(request);
    }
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

  private decide(r: Pending, decision: Decision) {
    if (decision === 'accept' && !r.approval.canAccept) throw new Error('服务端未提供一次性允许选项');
    this.respond(r, r.permissions !== undefined
      ? { permissions: decision === 'accept' ? r.permissions : {}, scope: 'turn' }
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
    if (this.pending.has(a.token)) this.resolveDefault(r, values);
  }

  private resolveDefault(r: Pending, choices?: (string | null)[]) {
    const a = r.approval;
    if (!this.pending.has(a.token)) return;
    let label = a.defaultLabel;
    if (a.questions) {
      const values = choices ?? a.defaultAnswers ?? [];
      const answers = Object.fromEntries(a.questions.flatMap((q, i) => {
        const value = values[i];
        return value ? [[q.id, { answers: [value] }]] : [];
      }));
      const chosen = values.filter(Boolean);
      const fallback = !chosen.length ? '跳过' : chosen.length === a.questions.length ? '提交默认选项' : '提交默认选项，跳过其余问题';
      label = choices ? chosen.length ? 'ChatGPT 已选 · ' + chosen.join('、').slice(0, 180) : 'ChatGPT 已跳过'
        : (r.selection ? '模型不可用，' : '') + fallback;
      this.respond(r, { answers });
    } else this.decide(r, r.automatic);
    r.state.autoResult = (r.selection || this.visible ? '等待超时' : '无可见工作台') + ' · ' + a.title + ' · ' + label;
    this.changed();
  }

  act(s: State, action: Extract<Action, { type: 'answer' | 'decide' }>) {
    const r = this.pending.get(action.token);
    if (!r || r.state !== s) throw new Error('请求已处理、已切换或已失效');
    const questions = r.approval.questions;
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
    let permissions: unknown;
    switch (method) {
      case 'item/tool/requestUserInput': {
        if (!task || !p.questions?.length || p.questions.length > 32) return this.rpc.reply(id, { answers: {} });
        a.title = '回答问题';
        a.questions = p.questions;
        a.defaultAnswers = p.questions.map(recommended);
        const count = a.defaultAnswers.filter(Boolean).length;
        a.defaultLabel = !count ? '跳过' : count === p.questions.length ? '提交默认选项' : '提交默认选项，跳过其余问题';
        break;
      }
      case 'item/commandExecution/requestApproval': {
        a.title = p.networkApprovalContext ? '网络访问' : '执行命令';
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
        a.title = '授权至本次任务结束';
        permissions = p.permissions ?? {};
        a.detail = JSON.stringify(permissions, null, 2);
        break;
      default:
        this.rpc.unsupported(id, method);
        s.notice = '当前版本无法处理请求 ' + method;
        return;
    }
    if (!task || (!a.questions && !a.detail.trim())) {
      this.rpc.reply(id, permissions !== undefined ? { permissions: {}, scope: 'turn' } : { decision: 'decline' });
      s.notice = '审批缺少有效的任务或操作详情，已拒绝。';
      return;
    }
    // humanCommand 是 App Server 明确要求本人确认的请求。即使处于完全访问，也不自动代签。
    a.canAccept = p.availableDecisions == null || p.availableDecisions.includes('accept');
    const automatic = a.canAccept && p.kind !== 'humanCommand' ? this.decision : 'decline';
    a.defaultLabel ??= automatic === 'accept' ? '允许本次' : '拒绝本次';
    const r: Pending = { id, state: s, approval: a, permissions, automatic };
    this.pending.set(a.token, r);
    if (!this.visible) return this.resolveDefault(r);
    const choose = this.autoSelect && a.defaultAnswers?.some(Boolean);
    if (choose) {
      a.autoSelect = true;
      a.defaultLabel = '由 ChatGPT 自动选择';
    }
    a.deadline = Date.now() + this.seconds * 1000;
    s.approvals.push(a);
    r.timer = setTimeout(() => choose ? this.choose(r) : this.resolveDefault(r), this.seconds * 1000);
    r.timer.unref();
  }
}
