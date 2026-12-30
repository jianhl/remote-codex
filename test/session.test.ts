import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { projectPaths } from '../src/paths';
import { itemPictureQuery } from '../src/pictureSource';
import { validAction, validQuery, type Id } from '../src/protocol';
import type { Rpc } from '../src/rpc';
import { Session } from '../src/session';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'test-project-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const index = join(dir, 'index');
  const calls: [string, object][] = [];
  const replies: [Id, object][] = [];
  const thread = { id: 't1', cwd: dir };
  const result = { thread, model: 'test', sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' };
  const turn = { id: 'v1', items: [], status: 'inProgress' as const };
  const rpc: Rpc = {
    async request<T>(method: string, params: object) {
      // 以下用例记录持久会话的请求，另测支持临时线程的执行端。
      if (method === 'thread/start' && 'ephemeral' in params && params.ephemeral)
        throw new Error('测试执行端不支持临时会话');
      calls.push([method, params]);
      const values: Record<string, unknown> = {
        'thread/start': result, 'thread/read': result, 'thread/resume': { ...result, sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request' }, 'thread/turns/list': { data: [] }, 'thread/goal/get': { goal: null },
        'turn/start': { turn }, 'turn/interrupt': {},
      };
      ok(method in values, '不应发起 ' + method);
      return values[method] as T;
    },
    reply(id, response) { replies.push([id, response]); },
    unsupported(id, method) { replies.push([id, { unsupported: method }]); },
  };
  const session = new Session(rpc, dir, index);
  session.approvals.presence({ type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 10, decision: 'accept' });
  const start = async () => {
    await session.restore();
    await session.act({ type: 'send', threadId: null, text: '测试中文' });
  };
  const complete = () => session.event('turn/completed', {
    threadId: 't1', turn: { ...turn, status: 'completed' },
  });
  return { start, complete, calls, replies, dir, index, rpc, session, s: session.state };
}

const ref = { threadId: 't1', turnId: 'v1', itemId: 'item' };
const cmd = { ...ref, cwd: '/project', command: 'echo OK' };

test('未发送也保存工作区审批方式，其他目录独立，无效旧值回退到帮我批准', async t => {
  const { session, calls, rpc, dir, index } = setup(t);
  await session.restore();
  assertAccess('auto');
  const action = { type: 'workspaceAccess', access: 'readOnly' } as const;
  ok(validAction(action));
  for (const access of ['inherit', 'custom', null, 'dangerFullAccess']) ok(!validAction({ ...action, access }));
  await session.act(action);
  await session.act({ type: 'switch', threadId: null });
  assertAccess('readOnly');
  const restored = new Session(rpc, dir, index);
  await restored.restore();
  equal(restored.state.access, 'readOnly');
  const other = new Session(rpc, dir, index + '-other');
  await other.restore();
  equal(other.state.access, 'auto');
  equal(calls.length, 0);
  await restored.act({ type: 'send', threadId: null, text: '保留只读选择' });
  equal((calls[0][1] as { permissions: string }).permissions, ':read-only');
  await rejects(restored.act({ ...action, access: 'full' }), /会话已切换/);
  equal(restored.snapshot({}).workspaceAccess, 'readOnly');
  writeFileSync(index, JSON.stringify({ cwd: dir, history: [], workspaceAccess: 'inherit' }));
  const legacy = new Session(rpc, dir, index);
  await legacy.restore();
  equal(legacy.state.access, 'auto');

  function assertAccess(value: string) {
    equal(session.snapshot({}).workspaceAccess, value);
    equal(session.snapshot({}).access, value);
  }
});

test('导出仅允许已核验来源及归属的线程，查询不切换或写入', async t => {
  const { session, rpc, start, index, dir, s } = setup(t);
  await start();
  const before = readFileSync(index, 'utf8');
  const thread = { id: 'foreign', cwd: dir + '-other', source: 'cli', recencyAt: 123, status: { type: 'idle' }, name: '另一工程' };
  const methods: string[] = [];
  rpc.request = async <T>(method: string) => {
    methods.push(method);
    if (method === 'thread/list') return { data: [thread], nextCursor: null } as T;
    if (method === 'thread/read') return { thread } as T;
    if (method === 'thread/turns/list') return { data: [{ id: 'a', items: [
      { type: 'userMessage', content: [{ type: 'text', text: '导出' }] }] }] } as T;
    throw new Error(method);
  };
  const action = { type: 'exportChat', threadId: thread.id } as const;
  await rejects(session.query(action), /刷新/);
  equal(methods.length, 0);
  await session.query({ type: 'browse', all: true, cursor: null });
  thread.source = 'vscode';
  await rejects(session.query(action), /不一致/);
  thread.source = 'cli';
  thread.cwd = dir;
  await rejects(session.query(action), /不一致/);
  thread.cwd += '-other';
  const answer = await session.query(action);
  ok(answer.type === 'exportChat' && answer.chat.title === thread.name);
  equal(methods.filter(m => m === 'thread/turns/list').length, 1);
  equal(session.state, s);
  equal(s.turnId, 'v1');
  equal(readFileSync(index, 'utf8'), before);
});

function titleFixture(t: TestContext) {
  const context = setup(t);
  const { rpc, session, dir } = context;
  const request = rpc.request.bind(rpc);
  const background: [string, object][] = [];
  const names: string[] = [];
  const thread = { id: 't1', cwd: dir, name: '' };
  rpc.request = async <T>(method: string, params: object) => {
    if (method === 'thread/start' && 'ephemeral' in params && params.ephemeral) {
      background.push([method, params]);
      return { thread: { id: 'title', ephemeral: true } } as T;
    }
    if ('threadId' in params && params.threadId === 'title') {
      background.push([method, params]);
      return { turn: { id: 'generate' } } as T;
    }
    if (method === 'thread/read') return { thread } as T;
    if (method === 'thread/name/set') {
      thread.name = (params as { name: string }).name;
      names.push(thread.name);
      return {} as T;
    }
    if (method === 'thread/delete') return {} as T;
    return request<T>(method, params);
  };
  const finish = async (text: string) => {
    session.event('turn/completed', { threadId: 'title', turn: { id: 'generate', status: 'completed',
      items: [{ type: 'agentMessage', id: 'a', text }] } });
    await new Promise(resolve => setImmediate(resolve));
  };
  return { ...context, background, names, thread, finish };
}

test('首条消息生成一次隔离标题，不发送编辑器上下文，切换窗口后仍保存到原会话', async t => {
  const { session, background, names, finish, index, complete } = titleFixture(t);
  await session.restore();
  const text = '更新自动化测试，检查发布流程';
  await session.act({ type: 'send', threadId: null, text,
    ide: { activeFile: 'private.ts', selection: '私密选区', openTabs: ['secret.md'] } });
  const before = readFileSync(index, 'utf8');
  const first = session.state;
  const viewer = {};
  session.attach(viewer);
  await session.act({ type: 'switch', threadId: null }, viewer);
  const switched = readFileSync(index, 'utf8');
  ok(!before.includes(text));
  deepEqual(background.map(([method]) => method), ['thread/start', 'turn/start']);
  const options = background[0][1] as Record<string, unknown>;
  equal(options.ephemeral, true);
  equal(options.isolatedDynamicTools, true);
  deepEqual(options.environments, []);
  deepEqual(options.dynamicTools, []);
  equal(options.model, first.model);
  equal(options.sandbox, 'read-only');
  ok(!/private\.ts|私密选区|secret\.md/.test(JSON.stringify(background)));
  const input = (background[1][1] as { input: { text: string }[] }).input;
  deepEqual(JSON.parse(input[0].text), { prompt: text });
  await finish('{"title":"  验证自动化发布流程  "}');
  deepEqual(names, ['验证自动化发布流程']);
  equal(session.state.threadId, null);
  equal(first.tasks.length, 1);
  equal(first.turnId, 'v1');
  equal(session.snapshot(viewer).running?.[0].title, names[0]);
  equal(session.snapshot(viewer).lastRename?.title, names[0]);
  equal(readFileSync(index, 'utf8'), switched);
  equal(background.at(-1)?.[0], 'thread/unsubscribe');
  complete();
  await session.act({ type: 'switch', threadId: 't1' }, viewer);
  await session.act({ type: 'send', threadId: 't1', text: '追问' }, viewer);
  equal(background.filter(([m]) => m === 'thread/start').length, 1);
  equal(session.state.threadTitle, names[0]);
});

test('手工改名和删除取消未完成的自动标题，迟到的生成结果不覆盖已保存的名称', async t => {
  for (const action of ['rename', 'other', 'delete'] as const) {
    const { session, background, thread, start, names, complete, finish } = titleFixture(t);
    await start();
    if (action === 'rename') await session.act({ type: 'rename', threadId: 't1', name: '手工名称' });
    if (action === 'other') thread.name = '其他工程已改名';
    if (action === 'delete') {
      complete();
      await session.act({ type: 'deleteChat', threadId: 't1' });
    }
    await finish('{"title":"迟到的自动标题"}');
    deepEqual(names, action === 'rename' ? ['手工名称'] : []);
    if (action === 'other') equal(session.state.threadTitle, '其他工程已改名');
    if (action !== 'other') ok(background.some(([m]) => m === 'turn/interrupt'));
    equal(background.at(-1)?.[0], 'thread/unsubscribe');
    if (action === 'delete') equal(session.state.threadId, null);
  }
});

test('自动标题为空、多行、超长或无法解析时，保留原始会话，主任务正常运行', async t => {
  for (const raw of ['{}', 'invalid', ...['', '甲\n乙', '字'.repeat(81)].map(title => JSON.stringify({ title }))]) {
    const { session, start, names, finish } = titleFixture(t);
    await start();
    await finish(raw);
    deepEqual(names, []);
    equal(session.state.threadTitle, undefined);
    equal(session.state.notice, '');
    equal(session.state.turnId, 'v1');
  }
});

test('删除严格核验所属工程、来源和执行状态，失败不清索引，成功只重置相关窗口', async t => {
  const { start, complete, session, rpc, dir, index } = setup(t);
  const action = { type: 'deleteChat', threadId: 't1' } as const;
  ok(validAction(action));
  for (const threadId of ['', null, 1, 'x'.repeat(257)]) ok(!validAction({ ...action, threadId }));
  await start();
  const watching = {}, elsewhere = {};
  session.attach(watching);
  session.attach(elsewhere);
  await session.act({ type: 'switch', threadId: null }, elsewhere);
  const before = readFileSync(index, 'utf8');
  const thread = { id: 't1', source: 'cli', cwd: dir, status: { type: 'idle' } };
  const deleted: object[] = [];
  rpc.request = async <T>(method: string, params: object) => {
    if (method === 'thread/read') return { thread } as T;
    equal(method, 'thread/delete');
    deleted.push(params);
    if (deleted.length === 1) throw Object.assign(new Error('method not found'), { code: -32601 });
    return {} as T;
  };
  await rejects(session.act({ ...action, threadId: 'unknown' }), /不属于/);
  await rejects(session.act(action, elsewhere), /仍在执行/);
  complete();
  thread.status.type = 'active';
  await rejects(session.act(action), /仍在执行/);
  thread.status.type = 'idle';
  thread.cwd = dir + '-elsewhere';
  await rejects(session.act(action), /不一致/);
  thread.cwd = dir;
  thread.source = 'vscode';
  await rejects(session.act(action), /不一致/);
  thread.source = 'cli';
  session.event('mcpServer/elicitation/request', { threadId: 't1', mode: 'url', url: 'https://example.com' }, 99);
  await rejects(session.act(action), /仍在执行/);
  session.event('serverRequest/resolved', { threadId: 't1', requestId: 99 });
  deepEqual(deleted, []);
  await rejects(session.act(action), /暂不支持删除/);
  equal(readFileSync(index, 'utf8'), before);
  equal(session.snapshot(watching).threadId, 't1');
  const active = session.state;
  await session.act(action, elsewhere);
  equal(session.state, active);
  equal(session.snapshot(watching).threadId, null);
  equal(session.snapshot(watching).cachedThreads, 0);
  equal(session.snapshot(elsewhere).lastDeleted, 't1');
  deepEqual(deleted, [{ threadId: 't1' }, { threadId: 't1' }]);
  deepEqual(JSON.parse(readFileSync(index, 'utf8')).history, []);
  await rejects(session.act(action), /不属于/);
});

test('重命名验证目标和单行标题，成功后更新运行列表，不重启当前轮或改写工程索引', async t => {
  const { session, rpc, start, calls, index } = setup(t);
  await start();
  const before = readFileSync(index, 'utf8');
  const action = { type: 'rename', threadId: 't1', name: '  打包与发布 🚀  ' } as const;
  ok(validAction(action));
  for (const name of ['', '  ', 'a\nb', 'a\x00b', 'x'.repeat(161), 1, null]) ok(!validAction({ ...action, name }));
  for (const threadId of [null, '', 'x'.repeat(257)]) ok(!validAction({ ...action, threadId }));
  const request = rpc.request.bind(rpc);
  rpc.request = async <T>(method: string, params: object) => {
    if (method !== 'thread/name/set') return request<T>(method, params);
    calls.push([method, params]);
    if ('name' in params && params.name === '失败') throw new Error('写入失败');
    return {} as T;
  };
  calls.length = 0;
  await rejects(session.act({ ...action, threadId: 'unknown' }), /不属于/);
  await session.act(action);
  deepEqual(calls, [
    ['thread/read', { threadId: 't1', includeTurns: false }],
    ['thread/name/set', { threadId: 't1', name: '打包与发布 🚀' }],
  ]);
  await rejects(session.act({ ...action, name: '失败' }), /写入失败/);
  session.event('thread/name/updated', { threadId: 'other', threadName: '不应影响当前窗口' });
  const snapshot = session.snapshot({});
  equal(snapshot.threadTitle, '打包与发布 🚀');
  equal(snapshot.running?.[0].title, snapshot.threadTitle);
  equal(snapshot.turnId, 'v1');
  session.event('thread/name/updated', { threadId: 't1', threadName: '服务端标题' });
  equal(session.state.threadTitle, '服务端标题');
  deepEqual(session.snapshot({}).lastRename, { id: 't1', title: '服务端标题' });
  equal(readFileSync(index, 'utf8'), before);
});

test('未加载的历史允许直接改名，核验来源和归属，恢复及接续沿用已保存的标题', async t => {
  const { session, rpc, start, dir, index } = setup(t);
  await start();
  const original = readFileSync(index, 'utf8');
  const thread = { id: 'old', name: '', preview: '原始消息', cwd: dir, source: 'cli',
    recencyAt: 123, updatedAt: 999, status: { type: 'notLoaded' } };
  const calls: string[] = [];
  rpc.request = async <T>(method: string, params: object) => {
    calls.push(method);
    if (method === 'thread/list') return { data: [thread], nextCursor: null } as T;
    if (method === 'thread/read' || method === 'thread/resume') return { thread, model: 'test' } as T;
    if (method === 'thread/name/set') { thread.name = (params as { name: string }).name; return {} as T; }
    if (method === 'thread/turns/list') return { data: [] } as T;
    if (method === 'thread/goal/get') return { goal: null } as T;
    if (method === 'turn/start') return { turn: { id: 'later', status: 'inProgress' } } as T;
    throw new Error(method);
  };
  const browse = { type: 'browse', cursor: null } as const;
  const rename = { type: 'rename', threadId: 'old', name: '归档计划' } as const;
  await session.query(browse);
  thread.source = 'vscode';
  await rejects(session.act(rename), /不一致/);
  thread.source = 'cli';
  thread.cwd = dir + '-moved';
  await rejects(session.act(rename), /不一致/);
  thread.cwd = dir;
  await session.act(rename);
  deepEqual(calls, ['thread/list', 'thread/read', 'thread/read', 'thread/read', 'thread/name/set']);
  equal(readFileSync(index, 'utf8'), original);
  equal(session.state.threadId, 't1');
  const page = await session.query(browse);
  ok(page.type === 'page' && page.rows[0].title === rename.name && page.rows[0].updated === 123000);
  await session.act({ type: 'switch', threadId: 'old' });
  equal(session.state.threadTitle, rename.name);
  await session.act({ ...rename, name: '新标题' });
  equal(session.state.historySnapshot, true);
  equal(calls.includes('thread/resume'), false);
  const restored = new Session(rpc, dir, index);
  await restored.restore();
  equal(restored.state.threadTitle, '新标题');
  await restored.act({ type: 'send', threadId: 'old', text: '继续' });
  equal(restored.state.threadTitle, '新标题');
});

test('工作区绑定只保存标识，不保存明文输入；沙箱和审核策略明确', async t => {
  const { start, index, calls, dir } = setup(t);
  equal(existsSync(index), false);
  await start();
  const id = (calls[1][1] as { clientUserMessageId: string }).clientUserMessageId;
  match(id, /^[a-f0-9-]{36}$/);
  deepEqual(calls, [
    ['thread/start', { cwd: dir, threadSource: 'user', permissions: ':workspace', runtimeWorkspaceRoots: [dir],
      approvalsReviewer: 'auto_review', approvalPolicy: 'on-request' }],
    ['turn/start', { threadId: 't1', clientUserMessageId: id, additionalContext: {},
      input: [{ type: 'text', text: '测试中文', text_elements: [] }] }],
  ]);
  const raw = readFileSync(index, 'utf8');
  equal(raw.includes('测试中文'), false);
  equal(JSON.parse(raw).active, 't1');
});

test('按 itemId 拼接中文流，终态全文只出现一次，过滤其他会话事件', async t => {
  const { start, session, s, complete } = setup(t);
  await start();
  for (const delta of ['正在', '处理']) session.event('item/agentMessage/delta', { ...ref, delta });
  session.event('item/agentMessage/delta', { ...ref, delta: '串话', threadId: 'other' });
  const task = s.tasks[0];
  equal(task.entries[0].text, '正在处理');
  session.event('item/completed', { ...ref, item: { type: 'agentMessage', id: 'item', text: '正在处理…' } });
  session.event('turn/plan/updated', { ...ref, plan: [{ step: '构建', status: 'completed' }] });
  complete();
  equal(s.turnId, null);
  equal(task.plan?.[0].step, '构建');
  equal(task.entries.length, 1);
  equal(task.entries[0].text, '正在处理…');
});

test('模型响应恢复时清除重试提示，输入回显、已有命令输出和其他轮次不影响提示', async t => {
  const { start, session } = setup(t);
  await start();
  const client = {};
  session.attach(client);
  const retry = (attempt: number) => session.event('error', {
    ...ref, willRetry: true, error: { message: `Reconnecting... ${attempt}/5` },
  });
  retry(1);
  session.event('item/started', { ...ref, item: { id: 'user', type: 'userMessage' } });
  session.event('item/commandExecution/outputDelta', { ...ref, delta: '已有命令继续输出' });
  session.event('item/agentMessage/delta', { ...ref, turnId: 'previous', delta: '迟到的输出' });
  equal(session.snapshot(client).notice, '模型响应正在重试，Reconnecting... 1/5');

  session.event('item/reasoning/summaryTextDelta', { ...ref, delta: '模型恢复推理' });
  equal(session.snapshot(client).notice, '');
  equal(session.snapshot(client).turnId, 'v1');

  retry(2);
  session.event('item/started', { ...ref, item: { id: 'next-command', type: 'commandExecution' } });
  equal(session.snapshot(client).notice, '');
});

test('轮次结束清除重试提示，迟到的重试事件不覆盖最终失败原因', async t => {
  for (const status of ['completed', 'interrupted', 'failed'] as const) {
    const { start, session } = setup(t);
    await start();
    const retry = { ...ref, willRetry: true, error: { message: 'Reconnecting... 1/5' } };
    session.event('error', retry);
    match(session.snapshot({}).notice, /Reconnecting/);
    const error = status === 'failed' ? { message: '模型服务不可用' } : undefined;
    if (error) session.event('error', { ...ref, willRetry: false, error });
    session.event('turn/completed', { threadId: 't1', turn: { id: 'v1', status, error } });
    session.event('error', retry);
    equal(session.snapshot({}).notice, error?.message ?? '');
    equal(session.state.tasks.at(-1)?.error, error?.message);
    equal(session.state.turnId, null);
  }
});

test('运行中允许新建，所有线程空闲前禁止停服，拦截重复提交与过期中断', async t => {
  const { start, session, complete, calls } = setup(t);
  await start();
  await rejects(session.act({ type: 'stop' }), /中断/);
  await rejects(session.act({ type: 'send', threadId: 't1', text: '重复输入' }), /中断/);
  await session.act({ type: 'switch', threadId: null });
  equal(session.state.turnId, null);
  await rejects(session.act({ type: 'stop' }), /中断/);
  await session.act({ type: 'switch', threadId: 't1' });
  await rejects(session.act({ type: 'interrupt', turnId: 'old' }), /已切换/);
  await session.act({ type: 'interrupt', turnId: 'v1' });
  equal(calls.at(-1)?.[0], 'turn/interrupt');
  complete();
  await rejects(session.act({ type: 'switch', threadId: 'foreign' }), /不属于本项目/);
  await session.act({ type: 'switch', threadId: null });
  await rejects(session.act({ type: 'send', threadId: 't1', text: '发给错误的线程' }), /会话已切换/);
});

test('命令审批保留原始 RPC id，双击和服务端已撤销的审批不会再次生效', async t => {
  const { start, session, s, replies } = setup(t);
  await start();
  session.event('item/commandExecution/requestApproval', cmd, 0);
  session.event('item/commandExecution/requestApproval', cmd, '0');
  const [a, b] = s.approvals;
  match(a.detail, /echo OK/);
  session.event('serverRequest/resolved', { threadId: 't1', requestId: '0' });
  await rejects(session.act({ type: 'decide', token: b.token, decision: 'accept' }), /失效/);
  await session.act({ type: 'decide', token: a.token, decision: 'decline' });
  await rejects(session.act({ type: 'decide', token: a.token, decision: 'accept' }), /失效/);
  deepEqual(replies, [[0, { decision: 'decline' }]]);
});

test('展示待写入文件的差异，权限仅在本轮有效，未知反向请求失败关闭', async t => {
  const { start, session, s, replies, complete } = setup(t);
  await start();
  session.event('item/started', { ...ref,
    item: { type: 'fileChange', id: 'item', changes: [{ path: 'README.md', diff: '+中文注释' }] } });
  session.event('item/fileChange/requestApproval', ref, 1);
  match(s.approvals[0].detail, /README.md\n\+中文注释/);
  await session.act({ type: 'decide', token: s.approvals[0].token, decision: 'accept' });
  const permissions = { network: { enabled: true } };
  session.event('item/permissions/requestApproval', { ...ref, permissions }, 2);
  await session.act({ type: 'decide', token: s.approvals[0].token, decision: 'accept' });
  session.event('unknown', ref, 3);
  session.event('item/commandExecution/requestApproval', cmd, 4);
  complete();
  equal(s.approvals.length, 0);
  deepEqual(replies, [[1, { decision: 'accept' }], [2, { permissions, scope: 'turn' }], [3, { unsupported: 'unknown' }]]);
});

test('冷启动只恢复本项目原线程，恢复失败后不能静默创建空会话', async t => {
  const { start, index, rpc, dir, calls } = setup(t);
  await start();
  const next = new Session(rpc, dir, index);
  await next.restore();
  equal(next.state.threadId, 't1');
  equal(next.state.historySnapshot, true);
  deepEqual(calls.slice(2).map(c => c[0]), ['thread/read', 'thread/turns/list', 'thread/goal/get']);
  rpc.request = async () => { throw new Error('provider mismatch'); };
  const failed = new Session(rpc, dir, index);
  await failed.restore();
  equal(failed.state.threadId, 't1');
  await rejects(failed.act({ type: 'send', threadId: 't1', text: '继续' }), /provider mismatch/);
});

test('只同步可见历史，多个面板共用一次读取，接手续写后忽略迟到的快照', async t => {
  const { dir, index, rpc, start, complete } = setup(t);
  await start();
  complete();
  const path = join(dir, 'sessions', 'rollout-test-t1.jsonl');
  mkdirSync(join(dir, 'sessions'));
  writeFileSync(path, '1');
  let id = 'old';
  let reads = 0;
  let pause: (() => Promise<void>) | undefined;
  const changed: (string | undefined)[] = [];
  const session = new Session({ ...rpc, codexHome: dir,
    async request<T>(method: string, params: object) {
      if (method === 'thread/read') return { thread: { id: 't1', cwd: dir, path } } as T;
      if (method !== 'thread/turns/list') return rpc.request<T>(method, params);
      const data = [{ id, status: 'completed', items: [] }];
      reads++;
      const pending = pause;
      pause = undefined;
      await pending?.();
      return { data } as T;
    },
  }, dir, index, undefined, thread => changed.push(thread));
  await session.restore();
  const clients = [{}, {}];
  const presence = { type: 'presence', visible: false, decision: 'decline', timeoutSeconds: 10 } as const;
  for (const c of clients) { session.attach(c); session.presence(c, presence); }
  id = 'updated';
  writeFileSync(path, '12');
  await session.pollHistory();
  equal(reads, 1);
  for (const c of clients) session.presence(c, { ...presence, visible: true });
  await Promise.all([session.pollHistory(), session.pollHistory()]);
  await session.pollHistory();
  equal(reads, 2);
  deepEqual(changed, ['t1']);
  for (const c of clients) equal(session.snapshot(c).tasks[0].id, id);

  let release!: () => void;
  const started = new Promise<void>(resolve => {
    pause = () => new Promise<void>(finish => { release = finish; resolve(); });
  });
  writeFileSync(path, '123');
  const slow = session.pollHistory();
  await started;
  await session.act({ type: 'send', threadId: 't1', text: '接手续写' }, clients[0]);
  release();
  await slow;
  equal(session.state.historySnapshot, undefined);
  equal(session.state.turnId, 'v1');
  deepEqual(changed, ['t1']);
});

test('独立后台只在写入时申请锁，查看历史和定期刷新不会接管会话', async t => {
  const { dir, index, rpc, start, complete, calls } = setup(t);
  await start();
  complete();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const session = new Session(rpc, dir, index);
  await session.restore();
  const client = {};
  session.attach(client);
  session.presence(client, { type: 'presence', visible: true, decision: 'decline', timeoutSeconds: 10 });
  t.mock.timers.tick(15000);
  await session.pollHistory();
  equal(session.snapshot(client).historySnapshot, true);
  equal(calls.some(([method]) => method === 'thread/resume'), false);
  await session.act({ type: 'send', threadId: 't1', text: '独立继续' }, client);
  deepEqual(calls.filter(([method]) => method === 'thread/resume'), [
    ['thread/resume', { threadId: 't1', excludeTurns: true, permissions: ':workspace', runtimeWorkspaceRoots: [dir],
      approvalsReviewer: 'auto_review', approvalPolicy: 'on-request' }],
  ]);
});

test('其他 Codex 持有会话时只读打开，写入锁释放后重试接续原线程', async t => {
  const { dir, index, rpc, start, complete } = setup(t);
  await start();
  complete();
  const history = JSON.parse(readFileSync(index, 'utf8')).history;
  const original = rpc.request.bind(rpc);
  const attempted: string[] = [];
  let error = 'thread-store conflict: thread t1 already has an active writer';
  rpc.request = async <T>(method: string, params: object) => {
    attempted.push(method);
    if (method === 'thread/resume' && error) throw new Error(error);
    if (method === 'thread/turns/list') {
      return { data: [{ id: 'old-turn', status: 'completed',
        items: [{ id: 'old-reply', type: 'agentMessage', text: '已保存的答复' }] }] } as T;
    }
    return original<T>(method, params);
  };

  const restored = new Session(rpc, dir, index);
  await restored.restore();
  const client = {};
  restored.attach(client);
  const send = { type: 'send', threadId: 't1', text: '继续' } as const;
  equal(restored.snapshot(client).writerConflict, undefined);
  deepEqual(attempted, ['thread/read', 'thread/turns/list', 'thread/goal/get']);
  await rejects(restored.act(send, client), /只读历史/);
  const readOnly = restored.snapshot(client);
  equal(readOnly.threadId, 't1');
  equal(readOnly.writerConflict, true);
  equal(readOnly.turnId, null);
  equal(readOnly.tasks[0].entries[0].text, '已保存的答复');
  deepEqual(readOnly.running, []);
  deepEqual(attempted.slice(3), ['thread/read', 'thread/resume', 'thread/turns/list', 'thread/goal/get']);
  await rejects(restored.act(send, client), /只读历史/);
  await rejects(restored.act({ type: 'settings', threadId: 't1', turnId: null, access: 'full' }, client), /只读历史/);
  equal(attempted.length, 7);

  // 常见的另一种错误格式也不应导致空白会话。显式切换回来重新读历史。
  await restored.act({ type: 'switch', threadId: null }, client);
  error = 'error resuming thread: invalid thread-store request: thread t1 already has a live local writer';
  await restored.act({ type: 'switch', threadId: 't1' }, client);
  equal(restored.snapshot(client).writerConflict, undefined);
  await rejects(restored.act(send, client), /只读历史/);
  equal(restored.snapshot(client).writerConflict, true);
  equal(attempted.filter(method => method === 'thread/resume').length, 2);

  error = 'thread t2 already has an active writer';
  await restored.act({ type: 'switch', threadId: 't1' }, client);
  await rejects(restored.act(send, client), /thread t2/);
  error = '';
  deepEqual(JSON.parse(readFileSync(index, 'utf8')).history, history);
  await restored.act(send, client);
  const resumed = restored.snapshot(client);
  equal(resumed.writerConflict, undefined);
  equal(resumed.threadId, 't1');
  equal(resumed.access, 'ask');
  equal(resumed.notice, '');
  equal(attempted.filter(method => method === 'turn/start').length, 1);
  equal(attempted.at(-1), 'turn/start');
});

test('同一目录软链接复用进程，不同目录隔离，拒绝不安全的状态目录', t => {
  const { dir } = setup(t);
  mkdirSync(join(dir, 'other'));
  symlinkSync(dir, join(dir, 'alias'));
  const paths = projectPaths(dir, dir);
  equal(paths.key, projectPaths(join(dir, 'alias'), dir).key);
  ok(paths.key !== projectPaths(join(dir, 'other'), dir).key);
  chmodSync(paths.dir, 0o755);
  throws(() => projectPaths(dir, dir), /私有目录/);
});

test('拒绝伪造任意命令、持久放行、空白和过长的消息', () => {
  equal(validAction({ type: 'exec', text: 'arbitrary' }), false);
  equal(validAction({ type: 'decide', token: '1', decision: 'acceptForSession' }), false);
  equal(validAction({ type: 'send', threadId: null, text: ' ' }), false);
  equal(validAction({ type: 'send', threadId: null, text: 'x'.repeat(32001) }), false);
  equal(validAction({ type: 'send', threadId: null, text: '你好' }), true);
});

test('缺少命令正文及补丁上下文时不会仅凭目录授权', async t => {
  const { start, session, replies, s } = setup(t);
  await start();
  session.event('item/commandExecution/requestApproval', { ...ref, cwd: '/project' }, 101);
  session.event('item/fileChange/requestApproval', { ...ref, grantRoot: '/project' }, 102);
  equal(s.approvals.length, 0);
  deepEqual(replies, [[101, { decision: 'decline' }], [102, { decision: 'decline' }]]);
});

test('即使服务端忽略工程筛选，也仅展示当前根目录；预览不能改写当前会话', async t => {
  const { session, start, complete, rpc, dir, s, index } = setup(t);
  await start();
  complete();
  const before = readFileSync(index, 'utf8');
  const thread = { id: 'other', cwd: dir, preview: '工程外部导入', updatedAt: 10,
    source: 'exec', status: { type: 'notLoaded' } };
  const called: string[] = [];
  rpc.request = async <T>(method: string, params: object) => {
    called.push(method);
    if (method === 'thread/list') {
      equal((params as { cwd: string }).cwd, dir);
      return { data: [thread, { ...thread, id: 'child', cwd: dir + '/sub' },
        { ...thread, id: 'wrong', cwd: dir + '-other' }], nextCursor: 'more' } as T;
    }
    if (method === 'thread/read') return { thread } as T;
    if (method === 'thread/turns/list') return { data: [
      { id: 'turn2', status: 'completed' }, { id: 'turn1', status: 'completed' },
    ] } as T;
    throw new Error('不应调用 ' + method);
  };
  const page = await session.query({ type: 'browse', cursor: null });
  ok(page.type === 'page');
  equal(page.next, 'more');
  deepEqual(page.rows.map(row => row.id), ['other']);
  await rejects(session.query({ type: 'preview', threadId: 'wrong' }), /本项目/);
  const preview = await session.query({ type: 'preview', threadId: 'other' });
  ok(preview.type === 'preview');
  deepEqual(preview.tasks.map(t => t.id), ['turn1', 'turn2']);
  equal(s.threadId, 't1');
  equal(readFileSync(index, 'utf8'), before);
  // 在预览和加载之间线程目录发生变化时，再做一次真实元数据检查。
  thread.cwd = dir + '/sub';
  await rejects(session.act({ type: 'switch', threadId: 'other' }), /目录/);
  equal(called.includes('thread/resume'), false);
  equal(s.threadId, 't1');
});

test('全部工作区按时间跨目录分页，打开前核验真实归属且不预读、不接管其他工程', async t => {
  const { session, start, complete, rpc, dir, s, index } = setup(t);
  await start();
  complete();
  const before = readFileSync(index, 'utf8');
  const remote = { id: 'foreign', cwd: dir + '-other', name: '另一条', preview: '摘要', updatedAt: 50,
    recencyAt: 5, source: 'appServer', status: { type: 'notLoaded' } };
  const older = { ...remote, id: 'old', cwd: dir, recencyAt: 2, updatedAt: 70 };
  const calls: string[] = [];
  rpc.request = async <T>(method: string, params: object) => {
    calls.push(method);
    if (method === 'thread/list') {
      ok(!('cwd' in params));
      const { cursor, sortKey } = params as { cursor: string | null; sortKey: string };
      equal(sortKey, 'recency_at');
      return (cursor === 'next' ? { data: [older], nextCursor: null } : { data: [
        { ...older, id: 'home', recencyAt: 3 }, remote, { ...older, id: 'bad', cwd: 'relative' },
      ], nextCursor: 'next' }) as T;
    }
    if (method === 'thread/read') return { thread: remote } as T;
    throw new Error('未预期的调用 ' + method);
  };
  const locate = { type: 'locate', threadId: remote.id } as const;
  await rejects(session.query(locate), /刷新/);
  const page = await session.query({ type: 'browse', all: true, cursor: null });
  ok(page.type === 'page' && page.all);
  equal(page.next, 'next');
  deepEqual(page.rows.map(row => [row.id, row.project, row.updated]), [
    ['foreign', remote.cwd, 5000], ['home', dir, 3000],
  ]);
  const more = await session.query({ type: 'browse', all: true, cursor: page.next });
  ok(more.type === 'page' && more.rows[0].id === 'old' && !more.next);
  const location = await session.query(locate);
  ok(location.type === 'locate' && location.cwd === remote.cwd && location.threadId === remote.id);
  await rejects(session.act({ type: 'switch', threadId: remote.id }), /不属于本项目/);
  remote.cwd = dir + '-moved';
  await rejects(session.query(locate), /不一致/);
  deepEqual(calls, ['thread/list', 'thread/list', 'thread/read', 'thread/read']);
  equal(s.threadId, 't1');
  equal(readFileSync(index, 'utf8'), before);
  ok(validQuery(locate));
  ok(!validQuery({ ...locate, threadId: '' }));
  ok(!validQuery({ type: 'browse', cursor: null, all: true, project: dir }));
  ok(!validQuery({ type: 'browse', cursor: null, all: 'true' }));
});

test('全局目录允许跨工程预览，不能在本工程加载另一目录的线程', async t => {
  const { session, start, complete, rpc, dir, s } = setup(t);
  await start();
  complete();
  const other = dir + '-other';
  mkdirSync(other);
  t.after(() => rmSync(other, { recursive: true, force: true }));
  const bytes = readFileSync(join(__dirname, 'fixtures/示例.png'));
  writeFileSync(join(other, 'frames.png'), bytes);
  writeFileSync(join(dir, 'frames.png'), '当前工程同名文件');
  const item = { type: 'imageView', id: 'view', path: 'frames.png' };
  const row = { id: 'cross', cwd: other, preview: '兄弟工程', updatedAt: 5,
    source: 'appServer', status: { type: 'notLoaded' } };
  rpc.request = async <T>(method: string) => {
    if (method === 'project/list') throw new Error('旧版本不支持此方法');
    if (method === 'thread/list') return { data: [row], nextCursor: null } as T;
    if (method === 'thread/read') return { thread: row } as T;
    if (method === 'thread/turns/list') return { data: [{ id: 'v', status: 'completed', items: [item] }] } as T;
    if (method === 'thread/items/read') return { data: [{ turnId: 'v', item }] } as T;
    throw new Error('不允许调用 ' + method);
  };
  await rejects(session.query({ type: 'browse', project: other, cursor: null }), /全部工程/);
  const all = await session.query({ type: 'projects', cursor: null });
  ok(all.type === 'projects');
  equal(all.projects.find(p => p.cwd === other)?.count, 1);
  await session.query({ type: 'browse', project: other, cursor: null });
  const preview = await session.query({ type: 'preview', threadId: row.id, project: other });
  ok(preview.type === 'preview' && preview.cwd === other);
  const query = itemPictureQuery(s, preview, { threadId: row.id, turnId: 'v', entryId: item.id, index: 0, preview: true });
  const answer = await session.query(query);
  ok(answer.type === 'image' && answer.base64 === bytes.toString('base64'));
  await rejects(session.act({ type: 'switch', threadId: row.id }), /本项目/);
  equal(s.threadId, 't1');
});

test('恢复时拒绝旧索引指向的标准会话，不读取正文或接管写入', async t => {
  const { start, rpc, index, dir, calls } = setup(t);
  await start();
  const session = new Session({ ...rpc, async request<T>(method: string, params: object) {
    if (method === 'thread/read') return { thread: { id: 't1', cwd: dir, source: 'vscode' } } as T;
    return rpc.request<T>(method, params);
  } }, dir, index);
  await session.restore();
  match(session.state.notice, /恢复失败/);
  await rejects(session.act({ type: 'send', threadId: 't1', text: '继续' }), /不一致|失败/);
  ok(!calls.some(([method]) => ['thread/resume', 'thread/turns/list'].includes(method)));
});

test('打开历史和发送失败不改变提交索引，冷启动仍能恢复从外部打开的线程', async t => {
  const { start, complete, session, rpc, index, dir, s } = setup(t);
  await start();
  complete();
  const original = s.history.slice();
  const thread = { id: 'outside', cwd: dir, model: 'test', recencyAt: 50, updatedAt: 500, preview: '较早的会话',
    source: 'cli', status: { type: 'idle' } };
  rpc.request = async <T>(method: string) => {
    if (method === 'thread/list') return { data: [thread], nextCursor: null } as T;
    if (method === 'thread/turns/list') return { data: [] } as T;
    if (method === 'thread/read' || method === 'thread/resume') return { thread, model: 'test' } as T;
    if (method === 'turn/start') throw new Error('提交未成功');
    throw new Error(method);
  };
  await session.query({ type: 'browse', cursor: null });
  await session.act({ type: 'switch', threadId: thread.id });
  deepEqual(s.history, original);
  await rejects(session.act({ type: 'send', threadId: thread.id, text: '重试' }), /未成功/);
  deepEqual(JSON.parse(readFileSync(index, 'utf8')).history, original);
  const next = new Session(rpc, dir, index);
  await next.restore();
  equal(next.state.threadId, thread.id);
  equal(next.state.model, 'test');
  deepEqual(next.state.history, original);
});

test('文件补丁增量替换占位项，最终事件不产生重复记录，超大补丁保留原文但不会批准', async t => {
  const { start, session, s, replies } = setup(t);
  await start();
  const item = { type: 'fileChange', id: ref.itemId, status: 'inProgress' };
  session.event('item/started', { ...ref, item });
  const changes = [{ path: 'n.txt', kind: { type: 'add' as const }, diff: '正文\n' }];
  session.event('item/fileChange/patchUpdated', { ...ref, changes });
  deepEqual(s.tasks[0].entries[0].changes, changes);
  session.event('item/completed', { ...ref, item: { ...item, status: 'completed', changes } });
  equal(s.tasks[0].entries.length, 1);
  equal(s.tasks[0].entries[0].status, 'completed');
  const huge = { ...ref, itemId: 'large' };
  session.event('item/started', { ...huge, item: { ...item, id: huge.itemId,
    changes: [{ ...changes[0], diff: 'x'.repeat(48001) }] } });
  session.event('item/fileChange/requestApproval', huge, 321);
  deepEqual(replies, [[321, { decision: 'decline' }]]);
  equal(s.approvals.length, 0);
});

test('已有窗口执行时可以直接回到当前轮，不重复恢复，也不接受过期轮次的追加请求', async t => {
  const { start, session, calls, s } = setup(t);
  await start();
  const count = calls.length;
  await session.act({ type: 'switch', threadId: 't1' });
  equal(calls.length, count);
  equal(s.turnId, 'v1');
  await rejects(session.act({ type: 'steer', turnId: 'other', threadId: 't1', text: '补充' }), /已结束/);
  equal(calls.length, count);
  equal(validAction({ type: 'steer', turnId: 'v1', threadId: 't1', text: '    ' }), false);
});

test('回答只发给 App Server，不能用审批冒充回答，回答后令牌失效', async t => {
  const { start, replies, s, session, index } = setup(t);
  await start();
  session.event('item/tool/requestUserInput', { ...ref, questions: [
    { id: 'size', header: '长度', question: '选择长度', isOther: false, isSecret: false,
      options: [{ label: '简要', description: '给出结论' }] },
    { id: 'note', header: '备注', question: '补充说明', isOther: false, isSecret: true, options: null },
  ] }, 0);
  const { token } = s.approvals[0];
  await rejects(session.act({ type: 'decide', token, decision: 'accept' }), /回答/);
  await rejects(session.act({ type: 'answer', token, answers: ['其他', '私有回答'] }), /有效选项/);
  await session.act({ type: 'answer', token, answers: ['简要', '私有回答'] });
  deepEqual(replies, [[0, { answers: { size: { answers: ['简要'] }, note: { answers: ['私有回答'] } } }]]);
  equal(s.approvals.length, 0);
  ok(!JSON.stringify(s).includes('私有回答'));
  ok(!readFileSync(index, 'utf8').includes('私有回答'));
  await rejects(session.act({ type: 'answer', token, answers: null }), /失效/);
});

test('无可见前端只允许普通审批一次，要求本人确认、无一次性选项、缺少正文均不自动放行', async t => {
  const { start, session, replies, s } = setup(t);
  await start();
  session.approvals.presence();
  session.event('item/commandExecution/requestApproval', cmd, 'a');
  session.event('item/commandExecution/requestApproval', { ...cmd, kind: 'humanCommand' }, 'b');
  session.event('item/commandExecution/requestApproval', { ...cmd, availableDecisions: ['acceptForSession', 'decline'] }, 'c');
  session.event('item/commandExecution/requestApproval', ref, 'd');
  const permissions = { network: { enabled: true } };
  session.event('item/permissions/requestApproval', { ...ref, permissions }, 'e');
  session.event('item/started', { ...ref, item: { type: 'fileChange', id: 'item',
    changes: [{ path: 'new.md', diff: '+文件内容' }] } });
  session.event('item/fileChange/requestApproval', ref, 'f');
  deepEqual(replies, [['a', { decision: 'accept' }], ['b', { decision: 'decline' }], ['c', { decision: 'decline' }],
    ['d', { decision: 'decline' }], ['e', { permissions, scope: 'turn' }], ['f', { decision: 'accept' }]]);
  equal(s.approvals.length, 0);
});

test('最后一个窗口离开时按顺序选首项，跳过纯文本和秘密问题，已有答案不会被覆盖', async t => {
  const { start, session, replies, s } = setup(t);
  await start();
  const question = { id: 'first', header: '格式', question: '选择格式', isSecret: false, isOther: true,
    options: [{ label: '简短', description: '' }, { label: '详细', description: '' }] };
  const before = Date.now();
  session.event('item/tool/requestUserInput', { ...ref, questions: [
    question, { ...question, id: 'recommend', options: [question.options[0], { label: '详细（推荐）', description: '' }] },
    { ...question, id: 'text', options: null }, { ...question, id: 'secret', isSecret: true },
  ] }, '1');
  const a = s.approvals[0];
  ok(a.deadline! >= before + 10000 && a.deadline! <= Date.now() + 10000);
  deepEqual(a.defaultAnswers, ['简短', '简短', null, null]);
  session.event('item/commandExecution/requestApproval', cmd, '2');
  await session.act({ type: 'decide', token: s.approvals[1].token, decision: 'decline' });
  session.approvals.presence();
  session.approvals.presence();
  deepEqual(replies, [['2', { decision: 'decline' }], ['1', { answers: {
    first: { answers: ['简短'] }, recommend: { answers: ['简短'] },
  } }]]);
  await rejects(session.act({ type: 'answer', token: a.token, answers: null }), /失效/);
  equal(s.approvals.length, 0);
});

test('多个窗口审批设置冲突时优先等待人工决定，隐藏和断连不能替已发出的请求授权', async t => {
  const { start, session, s, replies } = setup(t);
  await start();
  const a = {}, b = {};
  const auto = { type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 10, decision: 'accept' } as const;
  session.attach(a);
  session.attach(b);
  session.presence(a, { ...auto, approvalMode: 'manual', visible: false });
  session.presence(b, auto);
  equal(session.snapshot(b).automaticApprovals, false);
  session.event('item/commandExecution/requestApproval', cmd, 10);
  equal(s.approvals[0].deadline, undefined);
  session.detach(a);
  equal(session.snapshot(b).automaticApprovals, true);
  session.detach(b);
  deepEqual(replies, []);
  await session.act({ type: 'decide', token: s.approvals[0].token, decision: 'decline' });
  deepEqual(replies, [[10, { decision: 'decline' }]]);
});

test('只有查看当前会话的工作台才会让选择题等待，别的会话仍能处理普通审批', async t => {
  const { start, session, s, replies, complete } = setup(t);
  await start();
  const client = {};
  session.attach(client);
  session.presence(client, { type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 20, decision: 'decline' });
  await session.act({ type: 'switch', threadId: null }, client);
  const questions = [{ id: 'format', question: '格式', header: '', isOther: true, isSecret: false,
    options: [{ label: '简短', description: '' }, { label: '详细（推荐）', description: '' }] }];
  session.event('item/tool/requestUserInput', { ...ref, questions }, 'q');
  deepEqual(replies, [['q', { answers: { format: { answers: ['简短'] } } }]]);
  equal(s.approvals.length, 0);
  match(s.autoResult!, /无可见工作台/);
  session.event('item/commandExecution/requestApproval', cmd, 'cmd');
  ok(s.approvals[0].deadline);
  await session.act({ type: 'questionInput', token: s.approvals[0].token });
  ok(s.approvals[0].deadline, '问题输入不能取消命令审批的倒计时');
  session.event('item/completed', { ...ref, item: { type: 'agentMessage', id: 'msg', text: '请选择\n\n1. 简短\n2. 详细' } });
  complete();
  equal(s.replyCard?.deadline, undefined);
  deepEqual(s.replyCard?.suggested, ['简短']);
  await session.act({ type: 'switch', threadId: 't1' }, client);
  deepEqual(session.snapshot(client).replyCard?.suggested, ['简短']);
});

test('另一会话不能取消本题计时，输入后等最后一位查看者离开再自动答题', async t => {
  const { start, session, s, replies } = setup(t);
  await start();
  const a = {}, b = {};
  for (const client of [a, b]) {
    session.attach(client);
    session.presence(client, { type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 1, decision: 'accept' });
  }
  const questions = [{ id: 'test', question: '选择', header: '', isOther: false, isSecret: false,
    options: [{ label: '第一', description: '' }, { label: '第二', description: '' }] }];
  session.event('item/tool/requestUserInput', { ...ref, questions }, 1);
  const q = s.approvals[0];
  const input = { type: 'questionInput', token: q.token } as const;
  ok(validAction(input));
  equal(validAction({ type: 'questionInput', token: '' }), false);
  await session.act({ type: 'switch', threadId: null }, b);
  await session.act(input, b);
  ok(q.deadline);
  await session.act(input, a);
  equal(q.deadline, undefined);
  equal(q.editing, true);
  deepEqual(replies, []);
  session.detach(a);
  deepEqual(replies, [[1, { answers: { test: { answers: ['第一'] } } }]]);
  equal(s.approvals.length, 0);
  equal(session.snapshot(b).threadId, null);
});

test('切换设置不会重启倒计时，服务端撤回、轮次结束和手工决定均取消默认回复', async t => {
  const { start, session, replies, s, complete } = setup(t);
  await start();
  session.approvals.presence({ type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 1, decision: 'decline' });
  session.event('item/commandExecution/requestApproval', cmd, 'first');
  const deadline = s.approvals[0].deadline;
  session.event('item/commandExecution/requestApproval', cmd, 'withdrawn');
  session.event('serverRequest/resolved', { threadId: ref.threadId, requestId: 'withdrawn' });
  session.event('item/commandExecution/requestApproval', cmd, 'manual');
  await session.act({ type: 'decide', token: s.approvals[1].token, decision: 'accept' });
  session.approvals.presence({ type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 10, decision: 'accept' });
  equal(s.approvals[0].deadline, deadline);
  await new Promise(resolve => setTimeout(resolve, 1100));
  session.event('item/commandExecution/requestApproval', cmd, 'ended');
  complete();
  session.approvals.presence();
  deepEqual(replies, [['manual', { decision: 'accept' }], ['first', { decision: 'decline' }]]);
  match(s.autoResult!, /等待超时.*拒绝本次/);
});

test('审批人可在本轮切换，沙箱只改下轮，过期切换不能影响新轮次', async t => {
  const { start, session, s, rpc, calls, dir, index } = setup(t);
  await start();
  const request = rpc.request;
  rpc.request = async <T>(method: string, params: object) => {
    if (method.includes('/settings/update')) {
      calls.push([method, params]);
      return { status: 'applied' } as T;
    }
    return request(method, params);
  };
  const change = { type: 'settings', turnId: 'v1', threadId: 't1', access: 'auto' } as const;
  ok(validAction(change));
  for (const access of ['dangerFullAccess', 'never', {}, null, ['auto']]) equal(validAction({ ...change, access }), false);
  equal(validAction({ type: 'send', text: 'x', threadId: null, access: 'full', readOnly: true }), false);
  await rejects(session.act({ ...change, turnId: 'v0' }), /已改变/);
  await session.act(change);
  equal(s.access, 'auto');
  equal(s.live?.access, 'full');
  deepEqual(calls.at(-1), ['thread/settings/update', { threadId: 't1', approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review', permissions: ':workspace' }]);
  session.event('turn/completed', { threadId: 't1', turn: { id: 'v1', status: 'completed' } });
  session.event('turn/started', { threadId: 't1', turn: { id: 'v2', status: 'inProgress' } });
  equal(s.live?.access, 'auto');
  await session.act({ ...change, turnId: 'v2', access: 'ask' });
  deepEqual(calls.at(-1), ['turn/settings/update', { threadId: 't1', turnId: 'v2', approvalsReviewer: 'user' }]);
  equal(s.live?.access, 'ask');
  const next = new Session(rpc, dir, index);
  await next.restore();
  equal(next.state.access, 'ask');
  await next.act({ type: 'send', threadId: 't1', text: '恢复后继续' });
  equal(next.state.access, 'ask');
  deepEqual(calls.find(c => c[0] === 'thread/resume')?.[1], { threadId: 't1', excludeTurns: true,
    permissions: ':workspace', runtimeWorkspaceRoots: [dir], approvalsReviewer: 'user', approvalPolicy: 'on-request' });
});

test('旧版没有设置接口时暂存到下一轮，配置被拒绝时不篡改当前权限', async t => {
  const { start, complete, session, s, rpc, calls } = setup(t);
  await start();
  const request = rpc.request;
  let code = -32602;
  rpc.request = async <T>(method: string, params: object) => {
    if (method === 'thread/settings/update') throw Object.assign(new Error('设置不可用'), { code });
    return request<T>(method, params);
  };
  const change = { type: 'settings', turnId: 'v1', threadId: 't1', access: 'readOnly' } as const;
  await rejects(session.act(change), /不可用/);
  equal(s.access, 'full');
  code = -32601;
  await session.act(change);
  equal(s.access, 'readOnly');
  equal(s.live?.access, 'full');
  complete();
  match(s.settingsNote!, /下轮/);
  await session.act({ type: 'send', threadId: 't1', text: '下一轮' });
  const { clientUserMessageId } = calls.at(-1)![1] as { clientUserMessageId: string };
  match(clientUserMessageId, /^[a-f0-9-]{36}$/);
  deepEqual(calls.at(-1), ['turn/start', { threadId: 't1', additionalContext: {}, clientUserMessageId,
    input: [{ type: 'text', text: '下一轮', text_elements: [] }], approvalPolicy: 'on-request',
    approvalsReviewer: 'user', permissions: ':read-only' }]);
  equal(s.settingsNote, undefined);
});

test('同一补充的回执和事件乱序不会重复展示，中断不能误发给另一线程', async t => {
  const { start, session, s, rpc } = setup(t);
  await start();
  let clientId = '';
  const echo = () => session.event('item/completed', { ...ref, item: {
    type: 'userMessage', id: 'id-' + clientId, clientId, content: [{ type: 'text', text: '再检查一下' }],
  } });
  let before = false;
  rpc.request = async <T>(method: string, params: object) => {
    equal(method, 'turn/steer');
    const p = params as { expectedTurnId: string; clientUserMessageId: string; additionalContext: object };
    equal(p.expectedTurnId, ref.turnId);
    deepEqual(p.additionalContext, before ? {} : { ide_context: { kind: 'untrusted', name: 'ide_context',
      value: '# Context from my IDE setup:\n\n## Active file: a.ts\n\n## Active selection of the file:\n追加选区' } });
    equal(JSON.stringify(s.tasks).includes('追加选区'), false);
    clientId = p.clientUserMessageId;
    if (before) echo();
    return {} as T;
  };
  const steer = { type: 'steer', ...ref, text: '再检查一下' } as const;
  await session.act({ ...steer, ide: { activeFile: 'a.ts', openTabs: [], selection: '追加选区' } });
  equal(s.tasks[0].entries[0].status, 'queued');
  echo();
  echo();
  equal(s.tasks[0].entries.length, 1);
  equal(s.tasks[0].entries[0].status, undefined);
  before = true;
  await session.act(steer);
  equal(s.tasks[0].entries.length, 2);
  ok(s.tasks[0].entries.every(e => !e.status));
  await rejects(session.act({ type: 'interrupt', threadId: 'other', turnId: 'v1' }), /切换/);
});

test('等待追加回执期间的新输出排在补充之后，先到或迟到的接收事件都只更新原位置', async t => {
  const { start, session, s, rpc } = setup(t);
  await start();
  const output = (id: string) => session.event('item/completed', { ...ref, item: {
    type: 'agentMessage', id, phase: 'commentary', text: id,
  } });
  const echo = (clientId: string) => session.event('item/completed', { ...ref, item: {
    type: 'userMessage', id: 'id-' + clientId, clientId, content: [{ type: 'text', text: '补充' }],
  } });
  const messages = () => s.tasks[0].entries.map(e => e.text);
  let first = '';
  rpc.request = async <T>(method: string, params: object) => {
    equal(method, 'turn/steer');
    const { clientUserMessageId } = params as { clientUserMessageId: string };
    if (!first) {
      first = clientUserMessageId;
      output('第二步');
    } else {
      output('第三步');
      echo(clientUserMessageId);
    }
    return {} as T;
  };
  const steer = { type: 'steer', ...ref, text: '补充' } as const;
  output('第一步');
  await session.act(steer);
  deepEqual(messages(), ['第一步', '补充', '第二步']);
  await session.act(steer);
  echo(first);
  deepEqual(messages(), ['第一步', '补充', '第二步', '补充', '第三步']);
  ok(s.tasks[0].entries.every(e => !e.status));
});

test('远程窗口从同一条输出连续追加，消息按提交顺序排在传输途中产生的输出前', async t => {
  const { start, session, s, rpc } = setup(t);
  await start();
  for (const id of ['已显示', '传输中的新输出']) {
    session.event('item/completed', { ...ref, item: { type: 'agentMessage', id, text: id } });
  }
  const steer = { type: 'steer', ...ref, afterEntryId: '已显示', text: '第一次追加' } as const;
  ok(validAction(steer));
  equal(validAction({ ...steer, afterEntryId: 1 }), false);
  let calls = 0;
  rpc.request = async <T>(_method: string, params: object) => {
    ok(!('afterEntryId' in params));
    // 旧版在第二次提交时才回显第一条，且没带 clientId。
    if (++calls === 2) session.event('item/completed', { ...ref, item: {
      type: 'userMessage', id: 'server-id', content: [{ type: 'text', text: steer.text }],
    } });
    return {} as T;
  };
  await session.act(steer);
  await session.act({ ...steer, text: '第二次追加' });
  deepEqual(s.tasks[0].entries.map(e => e.text), ['已显示', '第一次追加', '第二次追加', '传输中的新输出']);
});

test('执行历史按服务端游标和条目锚点向前翻页，保留整页轮次且不改变实时快照', async t => {
  const { start, complete, session, rpc, index, dir } = setup(t);
  await start();
  complete();
  const original = rpc.request.bind(rpc);
  const long = { id: 'long', status: 'completed', items: [
    { id: 'q', type: 'userMessage', content: [{ type: 'text', text: '长时间构建' }] },
    ...Array.from({ length: 36 }, (_, i) => ({ id: 'cmd-' + i, type: 'commandExecution',
      status: 'completed', command: 'echo ' + i, aggregatedOutput: 'x'.repeat(17000) })),
  ] };
  const older = { id: 'older', status: 'completed', items: [{ id: 'a', type: 'agentMessage', text: '历史回复' }] };
  rpc.request = async <T>(method: string, params: object) => {
    if (method === 'thread/turns/list') {
      if ((params as { limit: number }).limit === 40) return { data: [long], nextCursor: 'opaque' } as T;
      deepEqual(params, { threadId: 't1', sortDirection: 'desc', limit: 10, itemsView: 'full', cursor: 'opaque' });
      return { data: [long, older], nextCursor: 'more' } as T;
    }
    if (method === 'thread/items/list') {
      const cursor = (params as { cursor: unknown }).cursor;
      deepEqual(params, { threadId: 't1', turnId: 'long', sortDirection: 'desc', limit: 10,
        cursor: cursor === 'more' ? 'more' : { type: 'item', itemId: 'cmd-7' } });
      return { data: [
        { turnId: 'other', item: older.items[0] },
        { turnId: 'long', item: long.items[5] },
        { turnId: 'long', item: { id: 'ignore', type: 'reasoning' } },
        { turnId: 'long', item: long.items[4] },
      ], nextCursor: 'more' } as T;
    }
    return original<T>(method, params);
  };
  const restored = new Session(rpc, dir, index);
  await restored.restore();
  const s = restored.state;
  equal(s.supportsHistoryPages, true);
  equal(s.earlierTurns, true);
  equal(s.historyCursor, 'opaque');
  equal(s.tasks[0].title, '长时间构建');
  equal(s.tasks[0].earlierEntries, true);
  equal(s.tasks[0].entries[0].id, 'cmd-7');
  const before = JSON.stringify(s);
  const turnPage = await restored.query({ type: 'turnHistory', threadId: 't1', cursor: s.historyCursor! });
  ok(turnPage.type === 'turnHistory');
  deepEqual(turnPage.tasks.map(task => task.id), ['older', 'long']);
  equal(turnPage.tasks[1].earlierEntries, true);
  equal(turnPage.next, 'more');
  const query = { type: 'entryHistory', threadId: 't1', turnId: 'long', before: 'cmd-7', cursor: null } as const;
  const itemPage = await restored.query(query);
  ok(itemPage.type === 'entryHistory');
  deepEqual(itemPage.entries.map(e => e.id), ['cmd-3', 'cmd-4']);
  await restored.query({ ...query, cursor: itemPage.next });
  await rejects(restored.query({ ...query, threadId: 'other' }), /切换/);
  equal(JSON.stringify(s), before);
  await rejects(session.query({ type: 'turnHistory', threadId: 'different', cursor: null }), /切换/);
  restored.event('turn/started', { threadId: 't1', turn: { ...long, id: 'other-window', status: 'inProgress' } });
  equal(JSON.stringify(s), before, '只读快照不订阅其他客户端事件');
  await restored.act({ type: 'send', threadId: 't1', text: '继续执行' });
  restored.event('turn/started', { threadId: 't1', turn: { ...long, id: 'latest', status: 'inProgress' } });
  equal(s.earlierTurns, true);
  equal(s.historyCursor, undefined);
  deepEqual(s.tasks.map(t => t.id), ['latest']);
});

test('产生第 41 轮时保留最近 40 轮并允许翻页', async t => {
  const { session, s, start, complete } = setup(t);
  await start();
  complete();
  for (let n = 2; n <= 41; n++)
    session.event('turn/completed', { threadId: 't1', turn: { id: 'v' + n, status: 'completed' } });
  equal(s.tasks.length, 40);
  equal(s.tasks[0].id, 'v2');
  equal(s.earlierTurns, true);
});

test('断开、切换和离线完成后的会话按需取消订阅，活跃、持续目标和其他窗口观看时不回收', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { start, session, calls, complete, rpc } = setup(t);
  const a = {}, b = {};
  await start();
  session.attach(a);
  session.attach(b);
  const leave = () => session.act({ type: 'switch', threadId: null }, a);
  const back = () => session.act({ type: 'switch', threadId: 't1' }, a);
  const count = () => session.snapshot(a).cachedThreads;
  await leave();
  t.mock.timers.tick(61000);
  equal(session.idle, false);
  equal(count(), 1);
  complete();
  equal(session.idle, true);
  t.mock.timers.tick(61000);
  equal(count(), 1, '另一窗口仍在阅读');
  session.detach(b);
  t.mock.timers.tick(59000);
  await back();
  t.mock.timers.tick(61000);
  equal(count(), 1, '切回取消原计时');
  equal(calls.length, 2, '切回没有重复 resume');
  await leave();
  session.event('thread/goal/updated', { threadId: 't1', goal: { status: 'active', objective: '继续' } });
  t.mock.timers.tick(61000);
  equal(count(), 1);
  equal(session.idle, false);
  session.event('thread/goal/cleared', { threadId: 't1' });
  equal(session.idle, true);
  const original = rpc.request.bind(rpc);
  let release!: () => void;
  rpc.request = async <T>(method: string, params: object) => {
    if (method !== 'thread/unsubscribe') return original<T>(method, params);
    calls.push([method, params]);
    await new Promise<void>(resolve => { release = resolve; });
    return {} as T;
  };
  t.mock.timers.tick(60000);
  equal(count(), 0);
  deepEqual(calls.slice(2), [['thread/unsubscribe', { threadId: 't1' }]]);
  const resuming = back();
  await Promise.resolve();
  equal(calls.length, 3, '新的 resume 必须等待取消订阅完成');
  release();
  await resuming;
  equal(count(), 1);
  equal(calls.filter(([method]) => method === 'thread/resume').length, 0);
  await session.act({ type: 'send', text: '接续', threadId: 't1' }, a);
  equal(calls.filter(([method]) => method === 'thread/resume').length, 1);
});

test('无人查看的任务结束后，独立于轮次的 MCP 请求仍能阻止停服', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { start, session, calls, complete, s } = setup(t);
  await start();
  await session.act({ type: 'switch', threadId: null });
  session.approvals.presence({ type: 'presence', visible: false, approvalMode: 'manual', timeoutSeconds: 1, decision: 'decline' });
  session.event('mcpServer/elicitation/request', { threadId: 't1', mode: 'url', url: 'https://example.com' }, 99);
  complete();
  equal(s.approvals.length, 1);
  equal(session.idle, false);
  t.mock.timers.tick(61000);
  equal(calls.length, 2);
  await rejects(session.act({ type: 'stop' }), /中断/);
  session.event('serverRequest/resolved', { threadId: 't1', requestId: 99 });
  equal(session.idle, true);
  t.mock.timers.tick(60000);
  equal(calls.at(-1)?.[0], 'thread/unsubscribe');
});
