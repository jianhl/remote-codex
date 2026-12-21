import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createFixture, until } from './fixture';
import { projectPaths } from '../src/paths';
import { connectTarget, resolveTarget } from '../src/target';
import type { Client } from '../src/client';
import type { State } from '../src/protocol';

async function main() {
  assert.equal(process.platform, 'win32');
  process.env.REMOTE_CODEX_IDLE_SECONDS = '2';
  const f = await createFixture();
  const paths = projectPaths(f.cwd);
  const clients: Client[] = [];
  const states: State[] = [];
  try {
    const target = await resolveTarget(f.cwd, { backend: 'native', executable: f.executable });
    const connect = async (n: number) => {
      clients[n] = await connectTarget(target, s => { states[n] = s; }, () => {});
      await until(() => states[n]?.ready, 'Windows 原生常驻宿主就绪');
    };
    await Promise.all([connect(0), connect(1)]);
    await until(() => states.every(s => s.connections === 2), '两个本地命名管道客户端');
    assert.equal(states[0].pid, states[1].pid);
    assert.equal(states[0].codexPid, states[1].codexPid);
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const file = join(f.cwd, '中文 图片.png');
    writeFileSync(file, Buffer.from(png, 'base64'));
    for (const source of [encodeURI(file), '中文%20图片.png']) {
      const img = await clients[1].send({ type: 'image', source });
      assert.ok(img?.type === 'image' && img.base64 === png);
    }
    console.log('Windows 盘符、中文空格和相对路径图片读取通过');
    await clients[0].send({ type: 'send', threadId: null, text: 'Windows 原生共享任务' });
    await f.waitRequest();
    const { pid, threadId, codexPid } = states[0];
    assert.ok(threadId && codexPid);
    await until(() => states[1].turnId, '另一窗口已看到真实执行中的任务');
    clients[0].dispose();
    clients[1].dispose();
    await delay(300);
    const answer = f.release();
    await connect(2);
    await until(() => !states[2].turnId && states[2].tasks[0]?.entries.at(-1)?.text === answer, '断开后完成');
    assert.deepEqual([states[2].pid, states[2].codexPid, states[2].threadId], [pid, codexPid, threadId]);
    assert.equal(f.count, 1);
    const page = await clients[2].send({ type: 'browse', cursor: null });
    assert.ok(page?.type === 'page' && page.rows.some(t => t.id === threadId));
    await clients[2].send({ type: 'stop' });
    await delay(1100);
    await connect(3);
    assert.notEqual(states[3].pid, pid);
    assert.equal(states[3].threadId, threadId);
    assert.equal(states[3].tasks[0].entries.at(-1)?.text, answer);
    console.log('Windows 原生 codex.exe 双窗口并发启动、命名管道、离线执行、重连和冷启动历史通过');
    const active = (id: number) => {
      try { process.kill(id, 0); return true; }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false; throw e; }
    };
    assert.equal(states[3].idleSeconds, 2);
    clients[3].dispose();
    await until(() => !active(states[3].pid) && !active(states[3].codexPid!), 'Windows 回收两个进程', 12000);
    await assert.rejects(connectTarget(target, () => {}, () => {}, true), { code: 'ENOENT' });
    console.log('Windows 原生断开且空闲后，服务和 Codex 进程已退出，命名管道已释放');
  } finally {
    f.close();
    for (const client of clients) client?.dispose();
    try {
      const c = await connectTarget(await resolveTarget(f.cwd, { backend: 'native' }), () => {}, () => {}, true);
      await c.send({ type: 'stop' }).catch(() => {});
      c.dispose();
    } catch { /* 没有启动成功时不尝试启动新进程 */ }
    await delay(1200);
    for (const dir of [paths.dir, f.dir]) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
