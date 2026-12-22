/** 同一存储、两个独立 App Server。另一端必须能在工作台仍显示该线程时重新取得写入权。 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '../src/client';
import { projectPaths } from '../src/paths';
import { itemPictureQuery } from '../src/pictureSource';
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
  const submit = async (threadId: string, text: string, during?: (id: string) => Promise<void>) => {
    f.setNext('wait');
    const { turn } = await standard!.request<{ turn: { id: string } }>('turn/start',
      { threadId, input: [{ type: 'text', text }] });
    await f.waitRequest();
    await during?.(turn.id);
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
    await agent.send({ type: 'presence', visible: true, decision: 'decline', timeoutSeconds: 1 });
    const second = await submit(threadId, '从标准插件继续', async turnId => {
      await until(() => state.tasks.at(-1)?.id === turnId, '工作台自动发现另一端的进行中轮次', 8000);
      assert.equal(state.tasks.at(-1)?.status, 'inProgress');
      assert.equal(state.turnId, null);
      assert.deepEqual(state.running, []);
      const preview = await agent!.send({ type: 'preview', threadId });
      assert.ok(preview?.type === 'preview' && preview.tasks.at(-1)?.status === 'inProgress');
      await assert.rejects(agent!.send({ type: 'interrupt', threadId, turnId }), /已结束或已切换/);
      const file = join(f.dir, 'frames.png');
      const original = join(__dirname, 'fixtures/示例.png');
      copyFileSync(original, file);
      f.setNext('wait');
      f.viewImage(file);
      await f.waitRequest();
      const entry = await until(() => state.tasks.at(-1)?.entries.find(e => e.pictures?.[0]?.name === 'frames.png'),
        '标准端仍在运行，工作台跟进工程外的工具图片', 8000);
      rmSync(file);
      const image = await agent!.send(itemPictureQuery(state, undefined, { threadId, turnId, entryId: entry.id, index: 0 }));
      assert.ok(image?.type === 'image' && image.base64 === readFileSync(original, 'base64'));
      assert.equal(state.historySnapshot, true);
      console.log('标准端执行期间删除工程外临时文件，工作台从只读历史取回同一张图片。');
    });
    await until(() => state.tasks.at(-1)?.entries.at(-1)?.text === second, '工作台自动收到另一端的最终回复', 8000);
    assert.equal(state.tasks.at(-1)?.status, 'completed');
    console.log('独立工作台自动跟进另一端的执行状态和完成回复，未取得中断或追加权限。');
    const follow = { type: 'send', threadId, text: '在原会话接续' } as const;
    await assert.rejects(agent.send(follow), /只读历史/);
    assert.ok(state.writerConflict);
    assert.equal(f.count, 3);
    f.setNext('wait');
    const { turn } = await standard!.request<{ turn: { id: string } }>('turn/start',
      { threadId, input: [{ type: 'text', text: '这次手动停止' }] });
    await f.waitRequest();
    await until(() => state.tasks.at(-1)?.id === turn.id, '写入冲突后继续跟踪标准插件', 8000);
    assert.equal(state.tasks.at(-1)?.status, 'inProgress');
    await standard!.request('turn/interrupt', { threadId, turnId: turn.id });
    await until(() => state.tasks.at(-1)?.status === 'interrupted', '标准端主动停止', 8000);
    assert.ok(state.tasks.at(-1)?.completedAt);
    await closeStandard();
    await until(() => !state.writerConflict, '写入进程释放后自动恢复输入', 8000);
    assert.equal(state.historySnapshot, true);
    assert.equal(state.threadId, threadId);
    assert.equal(f.count, 4);
    await agent.send(follow);
    await until(() => !state.turnId && state.tasks.length === 4, '在工作台继续原会话');
    assert.equal(state.threadId, threadId);
    assert.equal(state.historySnapshot, undefined);
    assert.equal(f.count, 5);
    assert.deepEqual(JSON.parse(readFileSync(paths.index, 'utf8')).history, []);
    console.log('主动停止后显示已中断，占用时没有重复发送，释放后可继续同一线程。');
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
