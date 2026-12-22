/** 两个客户端真正使用各自的协议连接。只模拟模型端，不能靠共享一个 Session 使两边看似一致。 */
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Client } from '../src/client';
import { projectPaths } from '../src/paths';
import { AppServer } from '../src/rpc';
import { writerPid } from '../src/historySync';
import { serverPid, stopIdle } from '../src/maintenance';
import { installBridge } from '../src/runtime';
import type { Id, State } from '../src/protocol';
import { createFixture, until } from './fixture';

async function testInterop() {
  const f = await createFixture();
  process.env.CODEX_HOME = join(f.dir, 'codex-home');
  const base = join(f.dir, 'official');
  const cli = installBridge(f.executable, 'test', join(__dirname, '../dist/bridge.cjs'), base);
  const paths = projectPaths(f.cwd, undefined, true);
  const previous = projectPaths(f.cwd);
  const agentFile = join(__dirname, '../dist/agent.cjs');
  let state!: State;
  let agent: Client | undefined;
  let requested: Id | undefined;
  const resolved = new Set<Id>();
  const completed = new Set<string>();
  const official = new AppServer(cli, f.cwd, (method, params, id) => {
    if (method === 'item/commandExecution/requestApproval') requested = id;
    if (method === 'serverRequest/resolved') resolved.add(params.requestId!);
    if (method === 'turn/completed') completed.add(params.turn!.id);
  }, () => {});
  const connect = async (upgradePid?: number) => {
    let connected = false;
    const client = await Client.connect(paths, s => { state = s; connected = true; }, () => {},
      () => ({ executable: cli, agentFile }), upgradePid);
    await until(() => connected && state?.ready, '工作台初始化');
    // 共享线程永远不得由后台选择第一项或进行离线批准，即使连入旧的自动化客户端。
    await client.send({ type: 'presence', visible: false, approvalMode: 'automatic', timeoutSeconds: 1, decision: 'accept' });
    return client;
  };
  const ide = { activeFile: 'src/one.ts', selection: 'ide-selection-marker', openTabs: ['src/two.ts'] };
  try {
    // 模拟从未启用桥接的工程升级。执行中的服务不允许被新窗口强制替换。
    agent = await Client.connect(previous, s => { state = s; }, () => {}, () => ({ executable: f.executable, agentFile }));
    await until(() => state?.ready, '独立模式就绪');
    await agent.send({ type: 'send', threadId: null, text: '切换前保留这条会话', access: 'ask' });
    await f.waitRequest();
    const oldPid = state.pid;
    const priorId = state.threadId;
    const busy = await connect(oldPid);
    assert.equal(state.pid, oldPid);
    assert.equal(state.shared, false);
    busy.dispose();
    f.release();
    await until(() => !state.turnId, '旧任务自然完成');
    agent.dispose();
    // 模拟映射端从启用标记识别共享，首次连接不带扩展宿主记录的旧 PID。
    process.env.REMOTE_CODEX_IDLE_SECONDS = '1';
    agent = await connect();
    assert.equal(state.shared, true);
    assert.notEqual(state.pid, oldPid);
    assert.equal(state.threadId, priorId);
    assert.equal(f.count, 1);
    console.log('独立任务执行中保持原进程，空闲后迁入共享后台，保留线程且未重发。');
    f.setNext('wait');
    await official.initialize();
    const pid = serverPid(base);
    assert.ok(pid);
    const { thread } = await official.request<{ thread: { id: string } }>('thread/start',
      { cwd: f.cwd, permissions: ':workspace', approvalPolicy: 'on-request', approvalsReviewer: 'user' });
    const threadId = thread.id;
    const { turn } = await official.request<{ turn: { id: string } }>('turn/start', {
      threadId, input: [{ type: 'text', text: '从桥接端开始', text_elements: [] }],
    });
    await f.waitRequest();
    assert.equal(state.shared, true);
    const page = await agent.send({ type: 'browse', cursor: null, find: threadId });
    assert.ok(page?.type === 'page' && page.rows.some(t => t.id === threadId), '工作台能发现桥接端线程');
    await agent.send({ type: 'switch', threadId });
    assert.equal(state.turnId, turn.id);
    assert.equal(state.access, 'ask');
    f.release(true);
    await until(() => requested !== undefined && state.approvals[0], '两端收到同一请求');
    const token = state.approvals[0].token;
    assert.equal(state.approvals[0].deadline, undefined);
    assert.ok(!existsSync(join(f.cwd, 'approved.txt')));
    official.reply(requested!, { decision: 'decline' });
    await until(() => !state.turnId && !state.approvals.length, '桥接端拒绝后工作台撤销原审批');
    await assert.rejects(agent.send({ type: 'decide', token, decision: 'accept' }), /失效/);
    assert.equal(f.count, 3);
    console.log('桥接端启动，工作台接手同一轮。桥接端拒绝后旧审批已失效。');

    requested = undefined;
    f.setNext('wait');
    await agent.send({ type: 'send', threadId, text: '工作台发起带上下文的操作', ide });
    const second = state.turnId!;
    await f.waitRequest();
    assert.deepEqual(f.ide, { path: true, selection: true, tabs: true, untrusted: true });
    assert.ok(!JSON.stringify(state.tasks).includes(ide.selection));
    f.release(true);
    await until(() => requested !== undefined && state.approvals.length, '工作台发起审批，两端同时可见');
    const nextToken = state.approvals[0].token;
    const once = state.approvals[0].options!.findIndex(o => o.label === '允许本次');
    assert.ok(once >= 0);
    agent.dispose();
    agent = await connect();
    await until(() => state.approvals[0]?.token === nextToken, '关窗保留同一次审批');
    await agent.send({ type: 'approvalOption', token: nextToken, index: once });
    await until(() => completed.has(second) && resolved.has(requested!) && !state.turnId, '桥接端收到处理结果');
    assert.ok(existsSync(join(f.cwd, 'approved.txt')));
    assert.equal(f.count, 5);
    console.log('工作台发起，真实 CLI 收到独立 IDE 上下文，断开重连后工作台允许本次，桥接端同步完成。');

    f.setNext('wait');
    await agent.send({ type: 'switch', threadId: null });
    await agent.send({ type: 'send', threadId: null, text: '工作台创建新线程', access: 'readOnly' });
    await f.waitRequest();
    const created = state.threadId!;
    const third = state.turnId!;
    const resumed = await official.request<{ sandbox: { type: string } }>('thread/resume',
      { threadId: created, excludeTurns: true });
    assert.equal(resumed.sandbox.type, 'readOnly');
    await official.request('turn/steer', { threadId: created, expectedTurnId: third,
      input: [{ type: 'text', text: '从桥接端追加', text_elements: [] }] });
    await until(() => completed.has(third) && !state.turnId, '跨界面追加并结束');
    assert.equal(state.tasks.length, 1);
    assert.equal(state.tasks[0].entries.filter(e => e.text === '从桥接端追加').length, 1);
    assert.equal(f.count, 7);
    assert.equal(serverPid(base), pid);
    const adapter = state.pid;
    const bridge = state.codexPid;
    agent.dispose();
    await until(() => !existsSync(paths.socket) && !existsSync('/proc/' + adapter)
      && !existsSync('/proc/' + bridge), '只回收工程桥接进程');
    assert.equal(serverPid(base), pid);
    agent = await connect();
    assert.notEqual(state.pid, adapter);
    assert.equal(state.threadId, created);
    assert.equal(f.count, 7);
    console.log('共享模式空闲后工程服务及桥接已退出，官方后台 PID 保持不变，重连没有重复提交。');
    // 开启共享前就存在的标准侧栏，任务结束后仍持有同一条会话。两个窗口需要一起恢复。
    const old = new AppServer(f.executable, f.cwd, (method, params) => {
      if (method === 'turn/completed') completed.add(params.turn!.id);
    }, () => {});
    let other: Client | undefined;
    let twin: State | undefined;
    try {
      await old.initialize();
      const { thread: stale } = await old.request<{ thread: { id: string } }>('thread/start', { cwd: f.cwd });
      const id = stale.id;
      f.setNext('answer');
      const { turn: done } = await old.request<{ turn: { id: string } }>('turn/start',
        { threadId: id, input: [{ type: 'text', text: '共享前的最后一轮' }] });
      await until(() => completed.has(done.id), '旧窗口执行完成');
      assert.equal(await writerPid(old.codexHome, id), old.pid);
      await agent.send({ type: 'browse', cursor: null, find: id });
      await agent.send({ type: 'switch', threadId: id });
      assert.ok(state.writerConflict && state.historySnapshot);
      assert.ok(state.notice.includes('PID ' + old.pid));
      const visible = { type: 'presence', visible: true, decision: 'decline', timeoutSeconds: 1 } as const;
      await agent.send(visible);
      other = await Client.connect(paths, s => { twin = s; }, () => {});
      await other.send(visible);
      await other.send({ type: 'switch', threadId: id });
      assert.ok(twin?.writerConflict);
      old.close();
      await until(() => !state.writerConflict && twin && !twin.writerConflict, '两个窗口自动接回旧会话', 8000);
      for (const view of [state, twin]) {
        assert.equal(view.threadId, id);
        assert.equal(view.historySnapshot, undefined);
        assert.equal(view.tasks.at(-1)?.id, done.id);
        assert.equal(view.notice, '');
      }
      assert.equal(await writerPid(old.codexHome, id), pid);
      assert.equal(f.count, 8);
      await official.request('thread/resume', { threadId: id, excludeTurns: true });
      f.setNext('wait');
      await other.send({ type: 'send', threadId: id, text: '另一台电脑接续原会话' });
      await f.waitRequest();
      const continued = twin.turnId!;
      await until(() => state.turnId === continued, '同一轮同步到第一个窗口');
      f.release();
      await until(() => completed.has(continued) && !state.turnId && !twin?.turnId, '标准端和两台电脑同步完成');
      assert.equal(f.count, 9);
      console.log('旧独立后台释放后，两个共享窗口自动恢复同一条会话，标准端同步完成，无重复发送。');
    } finally {
      other?.dispose();
      if (existsSync('/proc/' + old.pid)) old.close();
    }
    await agent.send({ type: 'stop' });
    assert.equal(serverPid(base), pid);
    assert.equal(await stopIdle(base), true);
    console.log('工作台创建只读线程，桥接端原轮追加，共用后台且无重发。');
  } finally {
    official.close();
    agent?.dispose();
    const pid = serverPid(base);
    if (pid) process.kill(pid, 'SIGTERM');
    await wait(650);
    f.close();
    for (const p of [paths, previous]) {
      if (!existsSync(p.socket)) rmSync(p.dir, { recursive: true, force: true });
    }
    if (!serverPid(base)) rmSync(f.dir, { recursive: true, force: true });
  }
}
testInterop().catch(e => { console.error(e); process.exitCode = 1; });
