import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyIdle } from '../src/idle';
import { Snapshots } from '../src/snapshots';

test('回收前逐页确认 CLI 全部会话，运行、未知、持续目标、异常游标和查询失败都保留服务', async () => {
  const check = (status: string, goal: string | null = null, repeat = false) =>
    verifyIdle(async <T>(method: string, params: object) => {
      if (method === 'thread/loaded/list') {
        const first = 'cursor' in params && params.cursor === null;
        return { data: [first ? 'first' : 'other'], nextCursor: first || repeat ? 'page2' : null } as T;
      }
      assert.ok('threadId' in params);
      const first = params.threadId === 'first';
      if (method === 'thread/read') {
        assert.ok('includeTurns' in params && params.includeTurns === false);
        return { thread: { status: { type: first ? 'idle' : status } } } as T;
      }
      assert.equal(method, 'thread/goal/get');
      return { goal: !first && goal ? { status: goal } : null } as T;
    });
  await check('notLoaded');
  await check('idle');
  await check('idle', 'complete');
  for (const status of ['active', 'systemError', 'unknown']) await assert.rejects(check(status), /取消停服/);
  await assert.rejects(check('idle', 'active'), /目标/);
  await assert.rejects(check('idle', 'unknown'), /目标/);
  await assert.rejects(check('idle', null, true), /空闲/);
  await assert.rejects(verifyIdle(async () => { throw new Error('timeout'); }), /timeout/);
});

test('临时标题线程也要检查运行状态，空闲后无需查询不受支持的目标', async () => {
  const check = (type: string) => verifyIdle(async <T>(method: string) => {
    if (method === 'thread/loaded/list') return { data: ['temp'], nextCursor: null } as T;
    assert.equal(method, 'thread/read');
    return { thread: { ephemeral: true, status: { type } } } as T;
  });
  await check('idle');
  await assert.rejects(check('active'), /取消停服/);
  await assert.rejects(check('unknown'), /取消停服/);
});

test('慢客户端只排队最新快照，隐藏时丢弃旧数据，恢复后仍能发送', async () => {
  const received: object[] = [];
  let finish!: (sent: boolean) => void;
  const stream = new Snapshots(data => {
    received.push(data);
    return new Promise(resolve => { finish = resolve; });
  });
  const sending = stream.send({ n: 1 });
  for (let n = 2; n <= 500; n++) void stream.send({ n });
  assert.deepEqual(received, [{ n: 1 }]);
  finish(true);
  await Promise.resolve();
  assert.deepEqual(received, [{ n: 1 }, { n: 500 }]);
  void stream.send({ n: 501 });
  stream.clear();
  finish(false);
  await sending;
  const shown = stream.send({ n: 502 });
  finish(true);
  await shown;
  assert.deepEqual(received, [{ n: 1 }, { n: 500 }, { n: 502 }]);
});
