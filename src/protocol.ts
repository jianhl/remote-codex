import type { Elicitation, FormAction } from './elicitation';
import type { IdeContext } from './ideContext';
import type { Usage } from './usage';
import type { WorkspaceScope } from './workspace';

export { version } from '../package.json';

/** 三处共享的最小数据结构。Webview 只能发业务操作，不能直接构造 App Server RPC。 */
export type Id = number | string;
export type Decision = 'accept' | 'decline';
export type AutoSelectMode = 'first' | 'model';
export type Access = 'ask' | 'auto' | 'full' | 'readOnly';
export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  phase?: 'commentary' | 'final_answer';
}
export interface ChatTranscript {
  title: string;
  turns: ChatMessage[][];
}
export interface Settings {
  model?: string;
  effort?: string;
  serviceTier?: string | null;
  access?: Access;
  plan?: boolean;
}
export type FileRef = { type: 'file' | 'folder'; path: string; root?: string };
export type ToolRef = { type: 'app' | 'plugin'; id: string };
export type CatalogItem = ToolRef & { name: string; description: string; icon?: string };
export type Attachment = FileRef | ToolRef | { type: 'sketch'; url: string };
export interface Goal { objective: string; status: string }
export type WorkspaceUpdate = { type: 'workspace'; workspace: WorkspaceScope };
interface Submission { text: string; attachments?: Attachment[]; ide?: IdeContext }
// 仅由扩展宿主根据 VS Code 的可见性事件和用户设置发送。不能把网页消息当作前端在线凭据。
export interface Presence {
  type: 'presence';
  visible: boolean;
  timeoutSeconds: number;
  decision: Decision;
  approvalMode?: 'manual' | 'automatic';
  autoSelect?: boolean;
  autoSelectMode?: AutoSelectMode;
}
export function validPresence(value: unknown): value is Presence {
  const p = value as Presence;
  return p?.type === 'presence' && typeof p.visible === 'boolean' && Number.isInteger(p.timeoutSeconds)
    && p.timeoutSeconds >= 1 && p.timeoutSeconds <= 3600 && (p.decision === 'accept' || p.decision === 'decline')
    && (p.approvalMode === undefined || p.approvalMode === 'manual' || p.approvalMode === 'automatic')
    && (p.autoSelect === undefined || typeof p.autoSelect === 'boolean')
    && (p.autoSelectMode === undefined || p.autoSelectMode === 'first' || p.autoSelectMode === 'model');
}
export type Action =
  | FormAction
  | { type: 'approvalOption'; token: string; index: number }
  | ({ type: 'send'; threadId: string | null; readOnly?: boolean } & Settings & Submission)
  | ({ type: 'goal'; threadId: string | null; objective: string | null } & Settings)
  | ({ type: 'settings'; threadId: string; turnId: string | null } & Settings)
  | { type: 'workspaceAccess'; access: Access }
  | ({ type: 'steer'; threadId: string; turnId: string; afterEntryId?: string } & Submission)
  | { type: 'answer'; token: string; answers: string[] | null }
  | { type: 'reply'; token: string; answers: string[] | null; ide?: IdeContext }
  | { type: 'questionInput'; token: string }
  | { type: 'refreshHistory'; threadId: string }
  | { type: 'rename'; threadId: string; name: string }
  | { type: 'deleteChat'; threadId: string }
  | { type: 'importChat'; chat: ChatTranscript }
  | { type: 'importArchive'; transfer: string }
  | { type: 'refreshTitle'; threadId: string }
  | { type: 'switch'; threadId: string | null }
  | { type: 'interrupt'; threadId?: string; turnId: string }
  | { type: 'decide'; token: string; decision: Decision }
  | { type: 'stop' };

/** 目录查询与当前会话分开。预览是单个窗口的临时数据，不能广播给所有客户端。 */
export type Query =
  | { type: 'usage' }
  | { type: 'models' }
  | { type: 'plugins'; threadId: string | null }
  | { type: 'apps'; threadId: string | null }
  | { type: 'files'; directory: string; root?: string; search?: string }
  // 仅允许扩展宿主从已确认的会话记录构造图片查询。
  | { type: 'image'; source: string; project?: string; cwd?: string }
  | { type: 'entryImage'; threadId: string; turnId: string; entryId: string; index: number;
      markdown?: { source: string; clicked: boolean } }
  // 本地映射的工程文件由宿主根据变更记录定位，只向发起请求的编辑器返回正文。
  | { type: 'changeText'; path: string; root?: string }
  | { type: 'projects'; cursor: string | null }
  | { type: 'browse'; cursor: string | null; project?: string; find?: string; all?: boolean }
  | { type: 'locate'; threadId: string }
  | { type: 'exportChat'; threadId: string }
  | { type: 'exportArchive'; threadId: string; external?: string[] }
  | { type: 'archiveChunk'; transfer: string; offset: number; data?: string; size?: number }
  | { type: 'turnHistory'; threadId: string; cursor: string | null }
  | { type: 'entryHistory'; threadId: string; turnId: string; before?: string; cursor: string | null; preview?: boolean }
  | { type: 'preview'; threadId: string; cursor?: string | null; project?: string };
export interface Project {
  id?: string;
  workspaceFile?: string;
  cwd: string;
  name: string;
  count: number;
  updated: number;
}
export interface Summary extends Binding {
  title: string;
  source: string;
  status: string;
  project?: string;
  projectName?: string;
  activity?: Pick<RunningChat, 'pending'>;
}
export interface RunningChat {
  id: string;
  title: string;
  updated?: number;
  pending?: 'approval' | 'question';
  deadline?: number;
}
export interface ModelOption {
  name: string;
  id: string;
  efforts: string[];
  defaultEffort?: string;
  isDefault: boolean;
  tiers?: { id: string; name: string; description: string }[];
  defaultTier?: string | null;
}
export interface ModelDefaults {
  model?: string;
  effort?: string;
  serviceTier?: string | null;
}
export type Answer =
  | Usage
  | { type: 'plugins' | 'apps'; items: CatalogItem[] }
  | { type: 'files'; items: FileRef[]; more: boolean }
  | { type: 'models'; models: ModelOption[]; defaults?: ModelDefaults }
  | { type: 'image'; mime: string; base64: string }
  | { type: 'changeText'; text: string | null }
  | { type: 'projects'; projects: Project[]; next: string | null }
  | { type: 'page'; cwd: string; project?: string; all?: boolean; rows: Summary[]; next: string | null }
  | { type: 'locate'; cwd: string; workspace?: WorkspaceScope; threadId: string; title?: string }
  | { type: 'exportChat'; threadId: string; chat: ChatTranscript }
  | { type: 'exportArchive'; threadId: string; transfer: string; size: number; missing: number; external: string[] }
  | { type: 'archiveChunk'; data?: string }
  | { type: 'turnHistory'; threadId: string; tasks: Task[]; next: string | null }
  | { type: 'entryHistory'; threadId: string; turnId: string; entries: Entry[]; next: string | null }
  | { type: 'preview'; cwd: string; workspace?: WorkspaceScope; threadId: string; tasks: Task[]; next: string | null };

const validId = (id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 256;

export function validQuery(value: unknown): value is Query {
  if (!value || typeof value !== 'object') return false;
  const q = value as Query;
  if (q.type === 'exportArchive') return validId(q.threadId) && (q.external === undefined ||
    Array.isArray(q.external) && q.external.every(source => typeof source === 'string' && source.length <= 8192));
  if (q.type === 'archiveChunk') return validId(q.transfer) && Number.isSafeInteger(q.offset) &&
    q.offset >= 0 && q.offset < archiveLimit && (q.data === undefined ? q.size === undefined :
      typeof q.data === 'string' && q.data.length > 0 && q.data.length <= archiveChunk * 4 / 3 &&
      Number.isSafeInteger(q.size) && q.size! > q.offset && q.size! <= archiveLimit);
  if (q.type === 'models' || q.type === 'usage') return true;
  if (q.type === 'plugins' || q.type === 'apps')
    return q.threadId === null || typeof q.threadId === 'string' && !!q.threadId && q.threadId.length <= 256;
  if (q.type === 'files') return (q.directory === '' || validPath(q.directory)) && validRoot(q.root) &&
    (q.search === undefined || typeof q.search === 'string' && !!q.search.trim() && q.search.length <= 256);
  if (q.type === 'image') return typeof q.source === 'string' && !!q.source && q.source.length <= 8192 &&
    (q.project === undefined || typeof q.project === 'string') && validRoot(q.cwd);
  if (q.type === 'entryImage') return [q.threadId, q.turnId, q.entryId].every(validId) &&
    Number.isSafeInteger(q.index) && q.index >= 0 && (q.markdown === undefined ? q.index < 10000 :
      !!q.markdown && typeof q.markdown.clicked === 'boolean' && typeof q.markdown.source === 'string' &&
      !!q.markdown.source && q.markdown.source.length <= 8192);
  if (q.type === 'changeText') return validPath(q.path) && validRoot(q.root);
  if (q.type === 'turnHistory' || q.type === 'entryHistory') {
    if (!validId(q.threadId) || (q.cursor !== null && (typeof q.cursor !== 'string' || q.cursor.length > 4096)))
      return false;
    return q.type === 'turnHistory' || validId(q.turnId) && (q.preview === undefined || typeof q.preview === 'boolean') && (q.before === undefined || validId(q.before));
  }
  if (q.type === 'locate' || q.type === 'exportChat') return validId(q.threadId);
  if (q.type !== 'projects' && q.project !== undefined && typeof q.project !== 'string') return false;
  if (q.type === 'browse' && q.all !== undefined && (typeof q.all !== 'boolean' ||
      q.all && (q.project !== undefined || q.find !== undefined))) return false;
  if (q.type === 'browse' && q.find !== undefined && typeof q.find !== 'string') return false;
  if (q.type === 'browse' || q.type === 'projects') return q.cursor === null || typeof q.cursor === 'string';
  return q.type === 'preview' && typeof q.threadId === 'string'
    && (q.cursor == null || typeof q.cursor === 'string');
}

/** 新增、删除的 diff 是完整文件正文，修改则是统一差异格式，不能仅按行首的正负号推断。 */
export interface FileChange {
  path: string;
  kind?: { type: 'add' | 'delete' } | { type: 'update'; move_path?: string | null };
  diff: string;
  truncated?: boolean;
}

export interface Entry {
  id: string;
  archived?: true;
  cwd?: string; exitCode?: number; durationMs?: number;
  clientId?: string;
  startedAtMs?: number;
  kind: 'user' | 'assistant' | 'command' | 'files' | 'plan' | 'tool';
  text: string;
  output?: string;
  changes?: FileChange[];
  questions?: { title: string; options?: string[] | null }[];
  // 图片只按条目读取。新服务只发名称，source 用于兼容旧服务的工程图片。
  pictures?: { name: string; source?: string }[];
  phase?: string;
  status?: string;
}
export interface Task {
  id: string;
  status: 'inProgress' | 'completed' | 'interrupted' | 'failed' | 'unconfirmed';
  entries: Entry[];
  startedAt?: number;
  title?: string;
  earlierEntries?: boolean;
  completedAt?: number;
  durationMs?: number;
  error?: string;
  plan?: { step: string; status: string }[];
}
/** 问题结构来自 App Server。网页只按数组序号提交答案，不能选择服务器的请求 ID。 */
export interface Question {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: { label: string; description: string }[] | null;
}
// 普通消息中的提问只提供下一轮回复建议，不能用它回复工具或授权。
export interface ReplyCard {
  token: string;
  turnId: string;
  questions: Question[];
  numbered: boolean;
  autoSelectMode?: AutoSelectMode;
  editing?: boolean;
  deadline?: number;
  defaultLabel?: string;
  choosing?: boolean;
  suggested?: (string | null)[];
  note?: string;
}
export interface Approval {
  form?: Elicitation;
  options?: { label: string; detail?: string; confirm?: boolean }[];
  autoSelect?: boolean;
  editing?: boolean;
  deadline?: number;
  defaultLabel?: string;
  defaultAnswers?: (string | null)[];
  choosing?: boolean;
  canAccept?: boolean;
  questions?: Question[];
  // 不把服务器 RPC id 暴露给网页。随机令牌只对应当前这一次、这一个待审批请求。
  token: string;
  title: string;
  detail: string;
  reason: string;
  turnId: string;
}
export interface Binding {
  id: string;
  updated: number;
}
export interface State {
  // 这是实际处理消息的常驻进程版本，可能与刚安装的 VSIX 不一致。
  agentVersion?: string;
  // 版本来自实际初始化的 App Server。update 仅在检测到可运行的另一份内置 CLI 时出现。
  cli?: { source: 'extension' | 'standalone' | 'custom'; version?: string; update?: string };
  // 同一工程的活动列表只有标题与待处理状态。每个窗口只接收自己选中线程的消息正文。
  running?: RunningChat[];
  serverTime?: number;
  supportsSessionSettings?: boolean;
  automaticApprovals?: boolean;
  supportsSettings?: boolean;
  supportsAdd?: boolean;
  goal?: Goal;
  plan?: boolean;
  workspaceAccess?: Access;
  access?: Access | 'custom';
  // 线程选择与执行中的有效设置可能不同，例如已选择完全访问，当前轮仍在工作区沙箱内。
  live?: ModelDefaults & { access?: Access | 'custom'; plan?: boolean };
  settingsNote?: string;
  autoResult?: string;
  replyCard?: ReplyCard;
  // 老版服务不会发送此标记。快照只通告能力，用量结果只发给请求方。
  supportsUsage?: boolean;
  supportsSharedLogin?: boolean;
  supportsSubmissionTime?: boolean;
  supportsSteer?: boolean;
  supportsSteerAnchor?: boolean;
  supportsCrossProjectActivity?: boolean;
  supportsThreadRename?: boolean;
  supportsThreadDelete?: boolean;
  supportsChatTransfer?: boolean;
  supportsChatArchive?: boolean;
  threadTitle?: string;
  // 让查看其他会话的窗口更新已经打开的列表，无需重新读取所有分页。
  lastRename?: { id: string; title: string };
  lastDeleted?: string;
  supportsImages?: boolean;
  supportsChangeText?: boolean;
  supportsQuestionCards?: boolean;
  supportsFirstChoice?: boolean;
  supportsServiceTier?: boolean;
  supportsWorkspaceScope?: boolean;
  supportsWriterConflict?: boolean;
  supportsEntryImages?: boolean;
  supportsHistoryPages?: boolean;
  supportsAllChats?: boolean;
  supportsPassiveHistory?: boolean;
  supportsHistorySync?: boolean;
  supportsWriterRecovery?: boolean;
  supportsRecordedImages?: boolean;
  idleSeconds?: number;
  cachedThreads?: number;
  earlierTurns?: boolean;
  historyCursor?: string | null;
  // 已核验的历史快照。独立后台尚未申请写入权，发送前须重新核验并恢复原会话。
  historySnapshot?: true;
  // 会话已在其他 Codex 进程打开。当前连接只有磁盘上的历史快照。
  writerConflict?: true;
  connections?: number;
  executionHost?: string;
  isolated?: true;
  pid: number;
  codexPid?: number;
  cwd: string;
  workspace?: WorkspaceScope;
  ready: boolean;
  threadId: string | null;
  turnId: string | null;
  model: string;
  effort?: string;
  serviceTier?: string | null;
  history: Binding[];
  tasks: Task[];
  approvals: Approval[];
  notice: string;
  context?: { used: number; limit: number };
}

/** 只检查当前窗口需要的能力。本地工程、远程宿主和自动 WSL 映射可直接访问同一份文件。 */
export function needsServiceUpgrade(s: State, mapped = false) {
  return !s.supportsSessionSettings || !s.supportsSettings || !s.supportsAdd || !s.supportsQuestionCards || !s.supportsFirstChoice
    || !s.supportsWorkspaceScope || !s.supportsWriterConflict || !s.supportsEntryImages || !s.supportsHistoryPages
    || !s.idleSeconds || !s.supportsAllChats || !s.supportsPassiveHistory || !s.supportsHistorySync
    || !s.supportsWriterRecovery || !s.supportsRecordedImages || !s.supportsSharedLogin || !s.supportsSteerAnchor
    || !s.supportsCrossProjectActivity || !s.supportsThreadRename || !s.supportsThreadDelete
    || !s.supportsChatTransfer || !s.supportsChatArchive || !validAccess(s.workspaceAccess)
    || !s.cli || !!s.cli.update || (mapped && !s.supportsChangeText);
}

/** 早期版本只有一个 turnId，新版还需覆盖其他窗口正在查看的线程。状态不明确时不自动切换。 */
export function idleForUpgrade(s: State) {
  return s.ready === true && Number.isSafeInteger(s.pid) && s.pid > 0 && s.turnId === null
    && Array.isArray(s.approvals) && !s.approvals.length && !s.running?.length
    && Array.isArray(s.tasks) && (s.historySnapshot === true || s.writerConflict === true || !s.tasks.some(t => t.status === 'inProgress'))
    && (s.historySnapshot === true || s.goal?.status !== 'active');
}
export type Packet =
  | { type: 'state'; state: State }
  | { type: 'ack'; id: number; error?: string; answer?: Answer };

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 执行主机统一使用正斜杠表示相对路径。后端仍需检查符号链接和文件类型。 */
export function validPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 4096 && !/[\\:\x00-\x1f]/.test(path)
    && path.split('/').every(part => !!part && part !== '.' && part !== '..');
}

function validRoot(root: unknown) {
  // 使用前还需与实际工作区根目录精确核对。
  return root === undefined || typeof root === 'string' && !!root && root.length <= 4096 && !/[\x00-\x1f]/.test(root);
}

function validSubmission({ text, attachments }: Submission) {
  if (typeof text !== 'string' || text.length > 32000) return false;
  if (attachments === undefined) return !!text.trim();
  if (!Array.isArray(attachments) || attachments.length > 16 || !text.trim() && !attachments.length) return false;
  let bytes = 0;
  return attachments.every(a => {
    if (a?.type === 'file' || a?.type === 'folder') return validRoot(a.root) &&
      (validPath(a.path) || a.type === 'folder' && a.path === '' && !!a.root);
    if (a?.type === 'app' || a?.type === 'plugin') return typeof a.id === 'string' && /^[\w.@-]{1,256}$/.test(a.id);
    if (a?.type !== 'sketch' || typeof a.url !== 'string') return false;
    bytes += a.url.length;
    return bytes <= 2800000 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(a.url);
  });
}

export const archiveLimit = 256 * 1024 * 1024;
export const archiveChunk = 1536 * 1024;
export const chatFileLimit = 4 * 1024 * 1024;
export const threadTitleLimit = 160;
export function validThreadName(name: unknown): name is string {
  return typeof name === 'string' && !!name.trim() && name.length <= threadTitleLimit
    && !/[\x00-\x1f\x7f\u2028\u2029]/.test(name);
}

// 导入只接受有角色的文字。路径、权限、工具调用、审批以及旧线程 ID 均不属于交换格式。
export function validChat(value: unknown): value is ChatTranscript {
  const chat = value as ChatTranscript;
  if (!validThreadName(chat?.title) || !Array.isArray(chat.turns) || !chat.turns.length) return false;
  let count = 0;
  let hasUser = false;
  for (const turn of chat.turns) {
    if (!Array.isArray(turn) || !turn.length) return false;
    for (const m of turn) {
      if (++count > 10000 || !m || (m.role !== 'user' && m.role !== 'assistant') ||
          typeof m.text !== 'string' || !m.text.trim() || m.text.includes('\0') ||
          (m.phase !== undefined && (m.role !== 'assistant' || !['commentary', 'final_answer'].includes(m.phase))))
        return false;
      if (m.role === 'user') hasUser = true;
    }
  }
  return hasUser;
}

/** 两道检查分别放在 Webview 边界和套接字边界，不能依赖前端禁用按钮来保护后台。 */
export function validAction(value: unknown): value is Action {
  if (!value || typeof value !== 'object') return false;
  const a = value as Action;
  switch (a.type) {
    case 'settings':
    case 'goal':
    case 'send':
      return (a.threadId === null || typeof a.threadId === 'string' && !!a.threadId)
        && (a.type === 'send' ? validSubmission(a)
        && (a.readOnly === undefined || typeof a.readOnly === 'boolean' && a.access === undefined)
        : a.type === 'goal' ? a.objective === null ? !!a.threadId :
          typeof a.objective === 'string' && !!a.objective.trim() && a.objective.length <= 4000
        : typeof a.threadId === 'string' && !!a.threadId && (a.turnId === null || typeof a.turnId === 'string')
          && (a.plan !== undefined || a.access !== undefined || a.model !== undefined || a.effort !== undefined || a.serviceTier !== undefined))
        && (a.plan === undefined || typeof a.plan === 'boolean')
        && (a.access === undefined || validAccess(a.access))
        && (a.model === undefined || typeof a.model === 'string' && !!a.model.trim() && a.model.length <= 160)
        && (a.effort === undefined || typeof a.effort === 'string' && /^[\w.-]{1,30}$/.test(a.effort))
        && (a.serviceTier === undefined || a.serviceTier === null ||
          typeof a.serviceTier === 'string' && /^[\w.-]{1,64}$/.test(a.serviceTier));
    case 'steer': return typeof a.threadId === 'string' && typeof a.turnId === 'string'
      && (a.afterEntryId === undefined || validId(a.afterEntryId)) && validSubmission(a);
    case 'elicit':
      return typeof a.token === 'string' && !!a.token && ['accept', 'decline', 'cancel'].includes(a.action)
        && (a.values === undefined || Array.isArray(a.values) && a.values.length <= 64
          && JSON.stringify(a.values).length <= 128000);
    case 'approvalOption':
      return typeof a.token === 'string' && !!a.token && Number.isSafeInteger(a.index) && a.index >= 0;
    case 'questionInput': return typeof a.token === 'string' && !!a.token && a.token.length <= 128;
    case 'reply':
    case 'answer': return typeof a.token === 'string' && (a.answers === null ||
      Array.isArray(a.answers) && a.answers.length <= 32 && a.answers.every(x => typeof x === 'string'
        && x.length <= 8000) && a.answers.join('').length <= 32000);
    case 'rename': return validId(a.threadId) && validThreadName(a.name);
    case 'workspaceAccess': return validAccess(a.access);
    case 'importArchive': return validId(a.transfer);
    case 'importChat': return validChat(a.chat);
    case 'deleteChat':
    case 'refreshTitle':
    case 'refreshHistory': return validId(a.threadId);
    case 'switch': return a.threadId === null || typeof a.threadId === 'string';
    case 'interrupt': return typeof a.turnId === 'string' && !!a.turnId &&
      (a.threadId === undefined || typeof a.threadId === 'string');
    case 'decide': return typeof a.token === 'string' && ['accept', 'decline'].includes(a.decision);
    case 'stop': return true;
    default: return false;
  }
}

export function validAccess(value: unknown): value is Access {
  return value === 'ask' || value === 'auto' || value === 'full' || value === 'readOnly';
}
