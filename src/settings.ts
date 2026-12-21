import { message, type Access, type ModelDefaults, type Settings, type State } from './protocol';
import type { Rpc, WireAccess } from './rpc';

/** 仅在服务端把四个固定选项翻译为协议字段。网页不能传入任意可写目录、审批规则或配置。 */
function review(access: Access) {
  return { approvalPolicy: access === 'full' ? 'never' : 'on-request',
    approvalsReviewer: access === 'auto' ? 'auto_review' : 'user' };
}

function permissionOptions(access: Access) {
  const permissions = access === 'full' ? ':danger-full-access' : access === 'readOnly' ? ':read-only' : ':workspace';
  return { ...review(access), permissions };
}

/** 未明确选权限时交给 App Server 结合项目、用户配置和组织策略解析。
 * 指定模式用官方内建权限配置，不另造可写目录，也不强开实验功能。 */
export function startOptions(cwd: string, settings: Settings, roots?: string[]) {
  const { access, model, serviceTier } = settings;
  return { cwd, threadSource: 'user', ...(model && { model }), ...(serviceTier !== undefined && { serviceTier }),
    ...(access && permissionOptions(access)), ...((roots || access) && { runtimeWorkspaceRoots: roots ?? [cwd] }) };
}

export function accessFrom(wire: WireAccess): State['access'] {
  const type = (wire.sandboxPolicy ?? wire.sandbox)?.type;
  if (!type) return undefined;
  const profile = wire.activePermissionProfile?.id;
  if (profile && ![':workspace', ':read-only', ':danger-full-access'].includes(profile)) return 'custom';
  if (type === 'readOnly') return 'readOnly';
  if (type === 'dangerFullAccess' && wire.approvalPolicy === 'never') return 'full';
  if (type !== 'workspaceWrite' || wire.approvalPolicy !== 'on-request') return 'custom';
  return ['auto_review', 'guardian_subagent'].includes(wire.approvalsReviewer ?? '') ? 'auto' : 'ask';
}

export function modelOptions({ model, effort, serviceTier }: ModelDefaults): ModelDefaults {
  // 省略速度表示继承，显式 null 才能从快速恢复标准。始终逐项取值，不能展开原始网页对象。
  return { ...(model && { model }), ...(effort && { effort }),
    ...(serviceTier !== undefined && { serviceTier }) };
}

export function turnOptions(s: State, settings: Settings) {
  // 协作模式必须附带模型。显式传 null 让服务使用该模式的内置开发者指令。
  const collaborationMode = settings.plan === undefined ? undefined : {
    mode: settings.plan ? 'plan' : 'default',
    settings: { model: settings.model || s.model, reasoning_effort: settings.effort ?? s.effort ?? null,
      developer_instructions: null },
  };
  return { ...modelOptions(settings), ...(settings.access && permissionOptions(settings.access)),
    ...(collaborationMode && { collaborationMode }) };
}

export function selection(s: State): State['live'] {
  return { model: s.model, effort: s.effort, serviceTier: s.serviceTier, access: s.access, plan: s.plan };
}

export function applySettings(s: State, settings: Settings) {
  if (settings.model && settings.model !== s.model) s.effort = undefined;
  Object.assign(s, modelOptions(settings));
  if (settings.access) s.access = settings.access;
  if (settings.plan !== undefined) s.plan = settings.plan;
}

/** thread/settings/update 只负责后续轮次。更新当前轮要另发一次请求，且必须绑定原 turnId。
 *  已经开始的推理、命令和待审批请求不受影响。当前轮接口没有 sandboxPolicy 和 approvalPolicy，
 *  所以从受限模式进入完全访问或反向切换，必须如实保留本轮的访问边界。
 */
export async function updateSettings(rpc: Rpc, s: State, settings: Settings, versionUnchanged: () => boolean) {
  const { threadId, turnId } = s;
  const access = settings.access;
  await rpc.request('thread/settings/update', { threadId, ...turnOptions(s, settings) });
  // 通知可能早于 RPC 回包。若服务端调整过用户选择，以它的快照为准。
  if (versionUnchanged()) applySettings(s, settings);
  s.settingsNote = undefined;
  if (!turnId || turnId !== s.turnId || !s.live) return;
  const live = s.live;
  const sameSandbox = (access === 'ask' || access === 'auto') && (live.access === 'ask' || live.access === 'auto');
  const patch = { ...modelOptions(settings), ...(access && sameSandbox && { approvalsReviewer: review(access).approvalsReviewer }) };
  if (!Object.keys(patch).length) return;
  try {
    const result = await rpc.request<{ status: string }>('turn/settings/update', { threadId, turnId, ...patch });
    if (s.turnId !== turnId) return;
    if (result.status === 'applied') {
      Object.assign(live, modelOptions(settings));
      if (sameSandbox) live.access = access;
    } else s.settingsNote = '当前轮未应用更改，已保存到下一轮。';
  } catch (error) {
    // 老版 CLI 可能只有线程接口。此时线程修改已成功，不能回滚界面或重发用户消息。
    if (s.turnId === turnId) {
      const reason = message(error);
      s.settingsNote = /fallback metadata/i.test(reason) ? '模型信息不完整，无法在本轮切换。'
        : /step_model_switching/i.test(reason) ? '此线程未开启运行中切换模型。'
          : '当前轮更新失败，' + reason;
    }
  }
}
