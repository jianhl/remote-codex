import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { setImmediate, setTimeout as wait } from 'node:timers/promises';
import { Client, projectSocket } from '../src/client';
import { connectTarget, resolveTarget } from '../src/target';
import { projectPaths } from '../src/paths';
import { idleForUpgrade, needsServiceUpgrade, type State } from '../src/protocol';
import { until } from './fixture';

test('只在旧常驻服务明确空闲时升级，检查其他窗口的任务、审批与活动目标', () => {
  const idle: State = { pid: 123, cwd: '/tmp', ready: true, threadId: 'a', turnId: null, model: '',
    history: [], tasks: [], approvals: [], notice: '' };
  assert.ok(needsServiceUpgrade(idle) && idleForUpgrade(idle));
  assert.ok(needsServiceUpgrade({ ...idle, supportsSettings: true }));
  assert.ok(needsServiceUpgrade({ ...idle, supportsSettings: true, supportsAdd: true, supportsChangeText: true }));
  const previous = { ...idle, supportsSettings: true, supportsAdd: true, supportsQuestionCards: true };
  assert.ok(needsServiceUpgrade(previous));
  const directoryOnly = { ...previous, supportsFirstChoice: true, supportsSessionSettings: true };
  assert.ok(needsServiceUpgrade(directoryOnly));
  const beforeWriterFix = { ...directoryOnly, supportsWorkspaceScope: true };
  assert.ok(needsServiceUpgrade(beforeWriterFix));
  const beforeEntryImages = { ...beforeWriterFix, supportsWriterConflict: true };
  assert.ok(needsServiceUpgrade(beforeEntryImages));
  const beforeHistoryPages = { ...beforeEntryImages, supportsEntryImages: true };
  assert.ok(needsServiceUpgrade(beforeHistoryPages));
  const beforeIdleShutdown = { ...beforeHistoryPages, supportsHistoryPages: true };
  assert.ok(needsServiceUpgrade(beforeIdleShutdown));
  const beforeAllChats = { ...beforeIdleShutdown, idleSeconds: 300 };
  assert.ok(needsServiceUpgrade(beforeAllChats));
  const beforePassiveHistory = { ...beforeAllChats, supportsAllChats: true };
  assert.ok(needsServiceUpgrade(beforePassiveHistory));
  const beforeHistorySync = { ...beforePassiveHistory, supportsPassiveHistory: true };
  assert.ok(needsServiceUpgrade(beforeHistorySync));
  const beforeWriterRecovery = { ...beforeHistorySync, supportsHistorySync: true };
  assert.ok(needsServiceUpgrade(beforeWriterRecovery));
  const beforeRecordedImages = { ...beforeWriterRecovery, supportsWriterRecovery: true };
  assert.ok(needsServiceUpgrade(beforeRecordedImages));
  const beforeSharedLogin = { ...beforeRecordedImages, supportsRecordedImages: true };
  assert.ok(needsServiceUpgrade(beforeSharedLogin));
  const beforeCli = { ...beforeSharedLogin, supportsSharedLogin: true };
  assert.ok(needsServiceUpgrade(beforeCli));
  const beforeSteerAnchor = { ...beforeCli, cli: { source: 'extension' as const } };
  assert.ok(needsServiceUpgrade(beforeSteerAnchor) && idleForUpgrade(beforeSteerAnchor));
  const beforeCrossProjectActivity = { ...beforeSteerAnchor, supportsSteerAnchor: true };
  assert.ok(needsServiceUpgrade(beforeCrossProjectActivity));
  const beforeThreadRename = { ...beforeCrossProjectActivity, supportsCrossProjectActivity: true };
  assert.ok(needsServiceUpgrade(beforeThreadRename));
  const beforeTransfer = { ...beforeThreadRename, supportsThreadRename: true };
  assert.ok(needsServiceUpgrade(beforeTransfer));
  const beforeDelete = { ...beforeTransfer, supportsChatTransfer: true, workspaceAccess: 'auto' as const };
  assert.ok(needsServiceUpgrade(beforeDelete));
  const beforeArchive = { ...beforeDelete, supportsThreadDelete: true };
  assert.ok(needsServiceUpgrade(beforeArchive));
  const current = { ...beforeArchive, supportsChatArchive: true };
  assert.ok(needsServiceUpgrade({ ...current, cli: { ...current.cli, update: 'next' } }));
  assert.ok(!needsServiceUpgrade(current));
  assert.ok(needsServiceUpgrade(current, true));
  assert.ok(!needsServiceUpgrade({ ...current, supportsChangeText: true }, true));
  assert.ok(!idleForUpgrade(JSON.parse(JSON.stringify({ ...idle, turnId: undefined }))));
  assert.ok(idleForUpgrade({ ...idle, writerConflict: true, tasks: [{ id: 'v', status: 'inProgress', entries: [] }] }));
  for (const busy of [
    { ready: false }, { pid: 0 }, { turnId: 'v1' },
    { approvals: [{ token: 't', title: '', detail: '', reason: '', turnId: 'v1' }] },
    { running: [{ id: 'b', title: '', pending: 'question' }] },
    { tasks: [{ id: 'v2', status: 'inProgress', entries: [] }] },
    { goal: { objective: '继续', status: 'active' } },
  ] satisfies Partial<State>[]) assert.equal(idleForUpgrade({ ...idle, ...busy }), false);
});

test('无启动回调的连接不会在不存在服务时偷偷创建进程', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'client-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const paths = projectPaths(folder, folder);
  await assert.rejects(Client.connect(paths, () => {}, () => {}), { code: 'ENOENT' });
  assert.equal(existsSync(paths.socket), false);
  assert.equal(existsSync(paths.log), false);
});

test('两个入口同时冷启动，找不到 CLI 的入口仍能加入另一端刚启动的工程服务',
  { skip: process.platform !== 'linux' }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'client-race-'));
    const paths = projectPaths(home, home);
    const server = createServer(socket => socket.end());
    t.after(() => {
      server.close();
      rmSync(home, { recursive: true, force: true });
    });
    const socket = await projectSocket(paths, () => {
      // 首次拨号和检查工程锁后，另一入口才开始监听。
      server.listen(paths.socket);
      throw new Error('本入口未找到 codex');
    });
    socket.destroy();
    assert.ok(server.listening);
    assert.equal(existsSync(paths.log), false);
    // 不要误连同一主机的其他工程，也不要用以前的启动日志覆盖本次错误。
    const other = projectPaths(tmpdir(), home);
    writeFileSync(other.log, '上一次的错误');
    const missing = new Error('本次未找到独立 CLI');
    await assert.rejects(projectSocket(other, () => { throw missing; }), e => e === missing);
  });

test('已接通但没有返回快照的管道会超时，仅断开本连接', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'no-state-'));
  const paths = projectPaths(dir, dir);
  const server = createServer();
  server.listen(paths.socket);
  await once(server, 'listening');
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const connected = once(server, 'connection');
  const failure = assert.rejects(Client.connect(paths, () => assert.fail('没有状态'), () => {},
    () => assert.fail('不能启动第二份服务')), /未返回状态/);
  const [socket] = await connected as [Socket];
  t.after(() => socket.destroy());
  const closed = once(socket, 'close');
  socket.resume();
  await setImmediate();
  t.mock.timers.tick(10000);
  await failure;
  await closed;
  assert.ok(server.listening);
});

// 协议替身不能接触执行测试的用户的日常 Codex 登录。
function isolatedPaths(t: TestContext, folder: string) {
  const previous = process.env.REMOTE_CODEX_HOME;
  process.env.REMOTE_CODEX_HOME = join(folder, 'codex-home');
  t.after(() => {
    if (previous === undefined) delete process.env.REMOTE_CODEX_HOME;
    else process.env.REMOTE_CODEX_HOME = previous;
  });
  return projectPaths(folder);
}

test('空闲检查期间重连又断开，过期的检查结果不能停止服务', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-race-'));
  const paths = isolatedPaths(t, dir);
  const executable = join(dir, 'fake');
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const lines = require('node:readline').createInterface({input: process.stdin});
let checks = 0;
lines.on('line', raw => {
  const { id, method } = JSON.parse(raw);
  if (!id) return;
  const respond = () => console.log(JSON.stringify({ id, result: { data: [], nextCursor: null } }));
  if (method === 'thread/loaded/list' && !checks++) {
    fs.writeFileSync('checking','');
    const timer = setInterval(() => {
      if (fs.existsSync('release')) { clearInterval(timer); respond(); fs.writeFileSync('returned',''); }
    }, 20);
  } else respond();
});`, { mode: 0o700 });
  let state!: State;
  const clients: Client[] = [];
  const previous = process.env.REMOTE_CODEX_IDLE_SECONDS;
  t.after(async () => {
    if (previous === undefined) delete process.env.REMOTE_CODEX_IDLE_SECONDS;
    else process.env.REMOTE_CODEX_IDLE_SECONDS = previous;
    for (const client of clients) client.dispose();
    if (state && existsSync(paths.socket)) {
      process.kill(state.pid, 'SIGTERM');
      await until(() => !existsSync(paths.socket), '清理测试进程');
    }
    rmSync(paths.dir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.REMOTE_CODEX_IDLE_SECONDS = '1';
  clients.push(await Client.connect(paths, s => { state = s; }, () => {},
    () => ({ executable, agentFile: join(__dirname, '../dist/agent.cjs') })));
  const pid = state.pid;
  clients[0].dispose();
  await until(() => existsSync(join(dir, 'checking')), '回收前检查');
  clients.push(await Client.connect(paths, s => { state = s; }, () => {}));
  assert.equal(state.pid, pid);
  clients[1].dispose();
  await wait(100);
  writeFileSync(join(dir, 'release'), '');
  await until(() => existsSync(join(dir, 'returned')), '首次检查返回');
  await wait(250);
  assert.ok(existsSync(paths.socket));
  await until(() => !existsSync(paths.socket), '重新等待完整的回收周期');
});

test('同时冷启动只有一份常驻进程，两个窗口争用一个任务时只有一条提交成功', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'client-'));
  const paths = isolatedPaths(t, folder);
  const fake = join(folder, 'test-codex');
  // 独立的协议替身让普通 npm test 离线运行。跨 WSL 和 SSH 的验收使用真实二进制。
  writeFileSync(fake, `#!/usr/bin/env node
const lines = require('node:readline').createInterface({input: process.stdin});
let waiting;
lines.on('line', raw => {
  const {id,method,params}=JSON.parse(raw);
  if (!id) return;
  if (method==='account/read') {
    waiting=id;
    require('node:fs').writeFileSync('waiting-for-usage','');
    return;
  }
  if(method==='turn/interrupt' && waiting)
    console.log(JSON.stringify({id:waiting,result:{account:{type:'apiKey'}}}));
  const turn={id:'turn',status:'inProgress',items:[]};
  const result={
    'thread/start':{thread:{cwd:process.cwd(),id:'thread'},model:'test'},
    'turn/start':{turn}
  }[method] || {};
  console.log(JSON.stringify({id,result}));
  if(method==='turn/interrupt') console.log(JSON.stringify({method:'turn/completed',
    params:{threadId:params.threadId,turn:{...turn,status:'interrupted'}}}));
});
`, { mode: 0o700 });
  const states: State[] = [];
  const clients: Client[] = [];
  t.after(async () => {
    for (const c of clients) c.dispose();
    if (existsSync(paths.socket) && states[0]) {
      process.kill(states[0].pid, 'SIGTERM');
      await until(() => !existsSync(paths.socket), '测试后释放套接字');
    }
    rmSync(folder, { recursive: true, force: true });
    rmSync(paths.dir, { recursive: true, force: true });
  });
  const target = await resolveTarget(folder, { executable: fake });
  assert.equal(target.kind, 'native');
  assert.equal(target.folder, paths.cwd);
  await Promise.all([0, 1].map(async n => {
    clients[n] = await connectTarget(target, s => { states[n] = s; }, () => {}, false, join(__dirname, '../dist'));
  }));
  await until(() => states[0]?.ready && states[1]?.ready, '两个窗口均就绪');
  assert.equal(states[0].pid, states[1].pid);
  assert.equal(states[0].codexPid, states[1].codexPid);
  const results = await Promise.allSettled(clients.map(c => c.send({ type: 'send', threadId: null, text: '开始' })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  await assert.rejects(clients[1].send({ type: 'stop' }), /中断/);
  clients[0].dispose();
  clients[2] = await Client.connect(paths, s => { states[2] = s; }, () => {}, () => assert.fail('不能重新查找 CLI'));
  await until(() => states[2]?.turnId, '重连有活动任务');
  assert.equal(states[2].pid, states[0].pid);
  // 故意让账号读取卡住，直到收到另一个窗口的中断。用量若错误地进入了操作队列，测试会超时。
  const usage = clients[1].send({ type: 'usage' });
  await until(() => existsSync(join(folder, 'waiting-for-usage')), '用量查询已发出');
  await clients[2].send({ type: 'interrupt', turnId: 'turn' });
  assert.deepEqual(await usage, { type: 'usage', status: 'apiKey' });
  await until(() => states[1].tasks.at(-1)?.status === 'interrupted', '另一窗口收到中断事件');
  await clients[1].send({ type: 'stop' });
  await until(() => !existsSync(paths.socket), '显式停服');
});
