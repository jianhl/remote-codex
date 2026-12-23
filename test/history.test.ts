import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { History } from '../src/history';
import { resolveLastTurn } from '../src/historySync';
import type { Task } from '../src/protocol';
import { clientName, type Rpc } from '../src/rpc';

const thread = (id: string, updatedAt: number, recencyAt?: number) => ({
  id, cwd: '/demo', status: { type: 'idle' }, source: 'cli', preview: id, updatedAt, recencyAt,
});
function mock(request: (name: string, params: Record<string, unknown>) => object): Rpc {
  return { request: async <T>(method: string, params: object) =>
    request(method, params as Record<string, unknown>) as T, reply() {}, unsupported() {} };
}

test('相同工程的 VS Code 会话只接受 Remote Codex 客户端标识，不探查其他会话的轮次', async () => {
  const history = new History(mock(method => {
    equal(method, 'thread/list');
    return { data: [
      { ...thread('ours', 1, 1), source: 'vscode', originator: clientName },
      { ...thread('other', 3), source: 'vscode', originator: 'codex_vscode' },
      { ...thread('unmarked', 4), source: 'appServer', originator: 'codex_vscode' },
      { ...thread('unknown', 2), source: 'vscode' },
    ], nextCursor: null };
  }));
  deepEqual((await history.browse('/demo', null)).rows.map(row => row.id), ['ours']);
  deepEqual((await history.list(null, undefined, 'other')).data, []);
});

test('只推断没有结束信息的最后一轮，证据不足时保留未知状态', async () => {
  const last: Task = { id: 'turn', status: 'interrupted', entries: [] };
  const active = thread('t', 1);
  await resolveLastTurn(undefined, active, last);
  equal(last.status, 'unconfirmed');
  active.status.type = 'active';
  const current: Task = { ...last, status: 'interrupted' };
  await resolveLastTurn(undefined, active, current);
  equal(current.status, 'inProgress');
  for (const extra of [{ completedAt: 10 }, { durationMs: 0 }, { error: 'cancelled' }]) {
    const stopped: Task = { ...last, ...extra, status: 'interrupted' };
    await resolveLastTurn(undefined, active, stopped);
    equal(stopped.status, 'interrupted');
  }
});

test('按提交时间分页，访问时间、回复完成时间和另一工程的同名记录均不影响顺序', async () => {
  let lastVisit = 600;
  const history = new History(mock((name, params) => {
    equal(name, 'thread/list');
    equal(params.sortKey, 'recency_at');
    equal(params.sortDirection, 'desc');
    return { data: [thread('old', lastVisit, 10), thread('recent', 300, 20),
      { ...thread('foreign', lastVisit, 30), cwd: '/demo-fork' }], nextCursor: 'server-token' };
  }));
  const page = await history.browse('/demo', null);
  equal(page.next, 'server-token');
  deepEqual(page.rows.map(t => [t.id, t.updated]), [['recent', 20000], ['old', 10000]]);
  lastVisit = 900;
  deepEqual(await history.browse('/demo', null), page);
});

test('CLI 忽略精确 ID 条件时，打开全部工作区列表后页的会话仍能查到原记录', async () => {
  const history = new History(mock((method, params) => {
    equal(method, 'thread/list');
    deepEqual(params.includedThreadIds, ['earlier']);
    return params.cursor === 'next'
      ? { data: [thread('earlier', 2, 2)], nextCursor: null }
      : { data: [thread('later', 3, 3)], nextCursor: 'next' };
  }));
  const page = await history.browse('/demo', null, 'earlier');
  deepEqual(page.rows.map(row => row.id), ['earlier']);
});

test('旧 CLI 跨页排序，跳过无人提交的后台轮次，未知时间不以访问时刻补齐', async () => {
  let reads = 0;
  const history = new History(mock((name, params) => {
    if (name === 'thread/list') {
      if (params.sortKey === 'recency_at') throw new Error('unknown variant recency_at');
      if (params.cursor) return { data: [thread('31', 1000), thread('empty', 5000)], nextCursor: null };
      return { data: Array.from({ length: 30 }, (_, i) => thread(String(i + 1), 500 - i)), nextCursor: 'next' };
    }
    equal(name, 'thread/turns/list');
    equal(params.itemsView, 'summary');
    reads++;
    if (params.threadId === 'empty') return { data: [] };
    return { data: [{ startedAt: 8000, items: [{ type: 'agentMessage' }] },
      { startedAt: Number(params.threadId), items: [{ type: 'userMessage' }] }] };
  }));
  const first = await history.browse('/demo', null);
  ok(first.next);
  equal(first.rows[0].id, '31');
  equal(first.rows.length, 30);
  const more = await history.browse('/demo', first.next);
  deepEqual(more.rows.map(t => [t.id, t.updated]), [['1', 1000], ['empty', 0]]);
  equal(more.next, null);
  equal(reads, 33); // 31 条已知的提交时间复用缓存，未知时间在第二次查询时再读一次。
});
