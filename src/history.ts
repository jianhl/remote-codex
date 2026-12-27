import { AppServer, clientName, type Rpc, type WireTurn } from './rpc';
import { threadTitleLimit, type Answer, type Query } from './protocol';
import type { WorkspaceScope } from './workspace';

// 两种客户端的 source 都可能是 vscode。按实际初始化标识核验，未报告标识的旧版
// 只能在独立目录里读非 vscode 记录，不能按工程路径推断为本扩展的会话。
export function isRemoteThread(thread: { source?: string; originator?: string | null }) {
  return thread.originator === clientName || (thread.source !== 'vscode' && !/vscode/i.test(thread.originator ?? ''));
}

interface ListedThread {
  originator?: string | null;
  id: string; cwd: string; recencyAt?: number | null; updatedAt: number; name?: string | null; preview: string;
  source: string; status: { type: string };
}
type Page = { data: ListedThread[]; nextCursor: string | null };
interface WorkspaceFilter {
  id?: string;
  owners: ReadonlyMap<string, WorkspaceScope>;
}

/** 时间统一用毫秒返回给前端。0 表示没有可核对的提交，不能把访问时间显示为“刚刚”。 */
export function submittedAt(t: Pick<ListedThread, 'recencyAt'>) {
  return t.recencyAt && t.recencyAt > 0 ? t.recencyAt * 1000 : 0;
}

export function threadTitle(t: { name?: string | null; preview?: string }) {
  return (t.name?.trim() || t.preview?.trim())?.slice(0, threadTitleLimit) || undefined;
}

export function threadSummary(t: ListedThread) {
  return {
    id: t.id, updated: submittedAt(t), source: t.source, status: t.status.type,
    title: threadTitle(t) || '未命名会话',
  };
}

/** 旧版 CLI 没有 recency_at。向前找最后含用户输入的轮次，跳过后台自动产生的轮次。
 * 只请求摘要，不加载完整命令和补丁。读取失败的会话仍可以在列表里打开。
 */
async function lastUserTime(rpc: Rpc, threadId: string) {
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const page: { data: WireTurn[]; nextCursor?: string | null } = await rpc.request('thread/turns/list',
      { threadId, cursor, sortDirection: 'desc', itemsView: 'summary', limit: 5 });
    for (const turn of page.data) {
      const user = turn.items?.findLast(e => e.type === 'userMessage');
      if (user) return user.startedAtMs ? Math.floor(user.startedAtMs / 1000) : turn.startedAt || 0;
    }
    cursor = page.nextCursor ?? null;
    if (cursor && seen.has(cursor)) break;
    if (cursor) seen.add(cursor);
  } while (cursor);
  return 0;
}

export class History {
  private legacy = false;
  private readonly cache = new Map<string, { version: number; time: number }>();
  constructor(private readonly rpc: Rpc) {}

  private async fillMissing(threads: ListedThread[]) {
    const queue = threads.filter(t => t.recencyAt == null);
    // 只为没有时间的旧记录补查，限制并发。updatedAt 只用于让缓存失效，不参与展示或排序。
    const worker = async () => {
      for (let t = queue.pop(); t; t = queue.pop()) {
        const cached = this.cache.get(t.id);
        if (cached?.version === t.updatedAt) t.recencyAt = cached.time;
        else {
          t.recencyAt = await lastUserTime(this.rpc, t.id).catch(() => 0);
          if (t.recencyAt) this.cache.set(t.id, { version: t.updatedAt, time: t.recencyAt });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(queue.length, 4) }, worker));
  }

  /** 当前工程和全局工程使用完全相同的时间来源和标题裁剪规则。 */
  async browse(cwd: string, cursor: string | null, find?: string, scope?: WorkspaceFilter): Promise<Extract<Answer, { type: 'page' }>> {
    if (!cwd) throw new Error('请选择一个有效的工程目录');
    const page = await this.list(cursor, scope?.id ? undefined : cwd, find, scope);
    const rows = page.data.map(threadSummary);
    return { type: 'page', cwd, ...(scope?.id && { project: scope.id }), rows, next: page.nextCursor };
  }

  async list(cursor: string | null, cwd?: string, find?: string, scope?: WorkspaceFilter): Promise<Page> {
    const limit = cwd || scope ? 30 : 100;
    const ids = scope?.id ? [...scope.owners].flatMap(([id, owner]) => owner.id === scope.id ? [id] : []) : undefined;
    if (ids && (!ids.length || find && !ids.includes(find))) return { data: [], nextCursor: null };
    // 工作区仅列出本工作台登记的线程，移除根目录后仍可按原绑定查询。
    const included = find ? [find] : ids && ids.length <= 100 ? ids : undefined;
    const fetch = (token: string | null, native: boolean) => this.rpc.request<Page>('thread/list', {
      ...(cwd ? { cwd } : {}), ...(included ? { includedThreadIds: included } : {}), archived: false,
      sortKey: native ? 'recency_at' : 'created_at', sortDirection: 'desc',
      sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
      modelProviders: [], limit: native ? limit : 100, cursor: token,
    });
    const allowed = (t: ListedThread) => isRemoteThread(t) && (!cwd || t.cwd === cwd) && (!find || t.id === find)
      && (!scope || scope.owners.get(t.id)?.id === scope.id);
    if (!this.legacy) {
      // 新版 App Server 在用户提交时更新 recencyAt。用同一字段在服务端排序和分页，
      // 避免打开旧记录、长任务结束后把上一页的最后一条挤到下一页。
      try {
        let page = await fetch(cursor, true);
        let data = page.data.filter(allowed);
        // 部分 CLI 会忽略 includedThreadIds。按 ID 打开旧会话时也要继续找后面的页。
        const seen = new Set([cursor]);
        while (!data.length && (scope || find) && page.nextCursor && !seen.has(page.nextCursor)) {
          seen.add(page.nextCursor);
          page = await fetch(page.nextCursor, true);
          data = page.data.filter(allowed);
        }
        await this.fillMissing(data);
        // 同一秒内提交时用固定 ID 打破平局。服务端对相等时间的返回顺序变化也不会让行跳动。
        data.sort((a, b) => submittedAt(b) - submittedAt(a) || b.id.localeCompare(a.id));
        return { data, nextCursor: page.nextCursor };
      } catch (e) {
        if (!/recency_at|sortKey|sort.key/i.test(String(e))) throw e;
        this.legacy = true;
      }
    }
    // 不支持该排序键的 CLI 必须先跨页合并，再按用户提交时间切页。
    const offset = Number(cursor ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('历史页已过期，请刷新列表');
    const byId = new Map<string, ListedThread>();
    const seen = new Set<string>();
    let token: string | null = null;
    do {
      const page: Page = await fetch(token, false);
      for (const t of page.data) if (allowed(t)) byId.set(t.id, t);
      token = page.nextCursor;
      if (token && seen.has(token)) break;
      if (token) seen.add(token);
    } while (token);
    const all = [...byId.values()];
    await this.fillMissing(all);
    all.sort((a, b) => submittedAt(b) - submittedAt(a) || b.id.localeCompare(a.id));
    return { data: all.slice(offset, offset + limit), nextCursor: all.length > offset + limit ? String(offset + limit) : null };
  }
}

/** 已有的 0.1.0/0.1.1 常驻进程仍按 updated_at 排序。通过已核准目录上的独立只读
 * 连接取得新版排序。既不接管原会话，也不会向原任务发送 resume 或 stop。
 */
export async function legacyPage(executable: string, cwd: string, query: Extract<Query, { type: 'browse' }>) {
  const rpc = new AppServer(executable, cwd, () => {}, () => {});
  try {
    await rpc.initialize(8000);
    return await new History(rpc).browse(query.project ?? cwd, query.cursor, query.find);
  } finally { rpc.close(); }
}
