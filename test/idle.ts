/** 使用真实 CLI、独立账号目录和回环模型，实测关窗保活、回收进程、释放写入锁和冷恢复。 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Client } from '../src/client';
import { projectPaths } from '../src/paths';
import { idleForUpgrade, type State } from '../src/protocol';
import { createFixture, until } from './fixture';

async function main() {
  const f = await createFixture();
  process.env.REMOTE_CODEX_IDLE_SECONDS = '1';
  const paths = projectPaths(f.cwd);
  let state!: State;
  const clients: Client[] = [];
  const connect = async () => {
    let ready = false;
    const client = await Client.connect(paths, s => { state = s; ready = s.ready; }, () => {},
      () => ({ executable: f.executable, agentFile: join(__dirname, '../dist/agent.cjs') }));
    clients.push(client);
    await until(() => ready, '后台就绪');
    assert.equal(state.idleSeconds, 1);
    return client;
  };
  try {
    const a = await connect();
    await a.send({ type: 'send', threadId: null, text: '离线审批', access: 'ask' });
    await f.waitRequest();
    const { pid, codexPid, threadId, turnId } = state;
    assert.ok(codexPid && threadId && turnId);
    a.dispose();
    await wait(1300);
    f.release(true);
    await wait(1400);
    const b = await connect();
    assert.equal(state.pid, pid);
    assert.equal(state.turnId, turnId);
    const approval = await until(() => state.approvals[0], '离线审批');
    assert.ok(!existsSync(join(f.cwd, 'approved.txt')));
    await b.send({ type: 'decide', token: approval.token, decision: 'decline' });
    await until(() => idleForUpgrade(state), '拒绝后自然结束');
    const last = state.tasks.at(-1)!.entries.at(-1)!.text;
    const index = readFileSync(paths.index, 'utf8');
    b.dispose();
    await wait(300);
    const c = await connect();
    await wait(1300);
    assert.equal(state.pid, pid);
    await c.send({ type: 'browse', cursor: null });
    console.log('断开时执行和待审批超过回收时限仍保活，重连取消回收。');
    f.setNext('wait');
    await c.send({ type: 'send', threadId, text: '离线完成' });
    await f.waitRequest();
    c.dispose();
    await wait(1300);
    const final = f.release();
    await until(() => !existsSync(paths.socket) && !existsSync('/proc/' + pid) &&
      !existsSync('/proc/' + codexPid), '离线完成后回收进程和套接字', 9000);
    assert.equal(JSON.parse(readFileSync(paths.index, 'utf8')).active, JSON.parse(index).active);
    console.log('离线完成后服务 PID', pid, '和 Codex PID', codexPid, '均已退出，套接字已释放。');
    const d = await connect();
    assert.notEqual(state.pid, pid);
    assert.notEqual(state.codexPid, codexPid);
    assert.equal(state.threadId, threadId);
    assert.equal(state.threadTitle, '核对项目发布进度');
    assert.equal(f.titles, 1);
    assert.ok(!state.writerConflict);
    assert.equal(state.tasks[0].entries.at(-1)?.text, last);
    assert.equal(state.tasks[1].entries.at(-1)?.text, final);
    assert.equal(f.count, 3);
    await d.send({ type: 'stop' });
    console.log('冷启动恢复原会话，两轮结果完整，未重发。');
  } finally {
    for (const c of clients) c.dispose();
    f.close();
    if (state && existsSync(paths.socket)) {
      try { process.kill(state.pid, 'SIGTERM'); } catch { /* 已退出 */ }
    }
    await wait(600);
    if (!existsSync(paths.socket)) {
      rmSync(paths.dir, { recursive: true, force: true });
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
