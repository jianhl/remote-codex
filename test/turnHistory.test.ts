import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { validQuery, type Entry, type Task } from '../src/protocol';
import { HistoryPages } from '../src/turnHistory';

test('历史请求须有明确的会话、轮次和有效游标', () => {
  const thread = { type: 'turnHistory', threadId: 't', cursor: null };
  ok(validQuery(thread));
  const entry = { ...thread, type: 'entryHistory', turnId: 'r' };
  ok(validQuery({ ...entry, before: 'item' }));
  for (const query of [{ ...thread, cursor: {} }, { ...thread, threadId: '' }, { ...entry, turnId: 1 },
    { ...entry, before: {} }, { ...entry, cursor: 'x'.repeat(4097) }]) equal(validQuery(query), false);
});

test('实时快照移动时仍能接续轮次和条目，重叠页不会重复、错序或覆盖实时内容', () => {
  const entry = (id: string): Entry => ({ id, kind: 'command', text: id });
  const task = (id: string): Task => ({ id, status: 'completed', entries: [] });
  const history = new HistoryPages('t');
  const recent = [task('2'), task('3'), task('4')];
  const page = { type: 'turnHistory', threadId: 't', next: null } as const;
  equal(history.add({ ...page, tasks: [task('4')] }, recent), 0);
  deepEqual(history.tasks(recent), recent);
  equal(history.add({ ...page, tasks: [task('1'), task('2')] }, recent), 1);
  const live = { ...task('4'), earlierEntries: true, entries: [entry('b'), entry('c')] };
  history.advance(recent, [live]);
  history.track('4');
  const current = [{ ...live, entries: [{ ...entry('c'), text: '更新' }, entry('d')] }];
  history.advance([live], current);
  history.add({ type: 'entryHistory', threadId: 't', turnId: '4', entries: [entry('a'), entry('b')], next: null }, current);
  const visible = history.tasks(current);
  deepEqual(visible.map(t => t.id), ['1', '2', '3', '4']);
  deepEqual(visible.at(-1)?.entries.map(e => e.text), ['a', 'b', '更新', 'd']);
  equal(current[0].entries.length, 2);
});
