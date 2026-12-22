/** 同一存储、两个独立 App Server。另一端必须能在工作台仍显示该线程时重新取得写入权。 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '../src/client';
import { projectPaths } from '../src/paths';
import type { State } from '../src/protocol';
import { AppServer } from '../src/rpc';
import { workspaceId } from '../src/workspace';
import { createFixture, until } from './fixture';

async function coexist() {
  const f = await createFixture();
  process.env.HOME = f.dir;
  process.env.CODEX_HOME = join(f.dir, 'codex-home');
  const file = join(f.dir, 'example.code-workspace');
  const scope = { id: workspaceId(file), file, name: '演示', roots: [f.cwd] };
  const paths = projectPaths(f.cwd, undefined, false, true, scope);
  const completed = new Set<string>();
  let state!: State;
  let agent: Client | undefined;
  let standard: AppServer | undefined;
  const connect = async () => {
    let ready = false;
    const client = await Client.connect(paths, s => { state = s; ready = s.ready; }, () => {},
      () => ({ executable: f.executable, agentFile: join(__dirname, '../dist/agent.cjs') }));
    await until(() => ready, '独立工作台就绪');
    return client;
  };
  const openStandard = async () => {
    const server = new AppServer(f.executable, f.cwd, (method, p) => {
      if (method === 'turn/completed') completed.add(p.turn!.id);
    }, () => {});
    await server.initialize();
    return server;
  };
  const submit = async (threadId: string, text: string) => {
    f.setNext('wait');
    const { turn } = await standard!.request<{ turn: { id: string } }>('turn/start',
      { threadId, input: [{ type: 'text', text }] });
    await f.waitRequest();
    const answer = f.release();
    await until(() => completed.has(turn.id), '标准端完成');
    return answer;
  };
  const closeStandard = async () => {
    const pid = standard!.pid;
    standard!.close();
    standard = undefined;
    await until(() => !existsSync('/proc/' + pid), '标准端正常退出');
  };
  try {
    agent = await connect();
    standard = await openStandard();
    const { thread } = await standard.request<{ thread: { id: string } }>('thread/start', { cwd: f.cwd });
    const threadId = thread.id;
    const first = await submit(threadId, '从标准插件提交');
    await closeStandard();
    const page = await agent.send({ type: 'browse', cursor: null });
    assert.ok(page?.type === 'page' && page.project === scope.id && page.rows[0]?.id === threadId);
    await agent.send({ type: 'switch', threadId });
    assert.equal(state.historySnapshot, true);
    assert.equal(state.tasks.at(-1)?.entries.at(-1)?.text, first);
    // 旧行为会在切换或冷恢复时占用该会话，下一次独立 resume 必然失败。
    for (const restart of [false, true]) {
      if (restart) {
        await agent.send({ type: 'stop' });
        agent.dispose();
        await until(() => !existsSync(paths.socket), '工程服务停止');
        agent = await connect();
        assert.equal(state.threadId, threadId);
        assert.equal(state.historySnapshot, true);
      }
      standard = await openStandard();
      await standard.request('thread/resume', { threadId, excludeTurns: true });
      if (!restart) await closeStandard();
    }
    console.log('空工作区索引发现标准端会话，打开和冷恢复期间另一进程仍能写入。');
    const second = await submit(threadId, '从标准插件继续');
    await agent.send({ type: 'refreshHistory', threadId });
    assert.equal(state.tasks.at(-1)?.entries.at(-1)?.text, second);
    const follow = { type: 'send', threadId, text: '在原会话接续' } as const;
    await assert.rejects(agent.send(follow), /只读历史/);
    assert.ok(state.writerConflict);
    assert.equal(f.count, 2);
    await closeStandard();
    await agent.send({ type: 'switch', threadId });
    await agent.send(follow);
    await until(() => !state.turnId && state.tasks.length === 3, '在工作台继续原会话');
    assert.equal(state.threadId, threadId);
    assert.equal(state.historySnapshot, undefined);
    assert.equal(f.count, 3);
    assert.deepEqual(JSON.parse(readFileSync(paths.index, 'utf8')).history, []);
    console.log('切回刷新可见标准端新回复。占用时没有重复发送，释放后在同一线程完成第三轮。');
  } finally {
    standard?.close();
    await agent?.send({ type: 'stop' }).catch(() => {});
    agent?.dispose();
    f.close();
    if (state) await until(() => !existsSync('/proc/' + state.pid), '独立服务退出');
    rmSync(f.dir, { recursive: true, force: true });
  }
}

coexist().catch(e => { console.error(e); process.exitCode = 1; });
