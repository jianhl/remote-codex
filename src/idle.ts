import type { Rpc } from './rpc';

// 由执行主机决定宽限时间。多个窗口共用同一进程，不能由某个窗口单独缩短。
const seconds = Number(process.env.REMOTE_CODEX_IDLE_SECONDS);
export const idleSeconds = Number.isInteger(seconds) && seconds >= 1 && seconds <= 86400 ? seconds : 300;

/** 只读检查。覆盖工作台没收到 turn/start 响应、已取消订阅或由其他客户端启动的任务。 */
export async function verifyIdle(call: Rpc['request']) {
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    type Page = { data: string[]; nextCursor: string | null };
    const page: Page = await call<Page>('thread/loaded/list', { cursor, limit: 100 }, 5000);
    if (!Array.isArray(page.data) || page.nextCursor !== null &&
        (typeof page.nextCursor !== 'string' || !page.nextCursor || seen.has(page.nextCursor)))
      throw new Error('无法确认后台是否空闲');
    for (const threadId of page.data) {
      const { thread } = await call<{ thread: { status: { type: string }; ephemeral?: boolean } }>(
        'thread/read', { threadId, includeTurns: false }, 5000);
      if (thread.status.type === 'notLoaded') continue;
      if (thread.status.type !== 'idle') throw new Error('仍有会话在运行、等待审批或状态异常，已取消停服。');
      // 标题和代选用的临时线程在取消订阅后仍可能列出。临时线程不支持目标查询。
      if (thread.ephemeral === true) continue;
      // 目标在两轮之间也可能处于活动状态。旧 CLI 明确不支持目标时才跳过。
      const result = await call<{ goal?: { status: string } | null }>('thread/goal/get', { threadId }, 5000)
        .catch(error => { if (error?.code !== -32601) throw error; });
      if (result?.goal && !['paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'].includes(result.goal.status))
        throw new Error('仍有活动目标或目标状态异常，已取消停服。');
    }
    cursor = page.nextCursor;
    if (cursor) seen.add(cursor);
  } while (cursor);
}
