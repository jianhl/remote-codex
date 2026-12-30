import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Additions, files } from '../src/additions';
import { validAction, validQuery } from '../src/protocol';
import { Session } from '../src/session';
import type { Rpc } from '../src/rpc';

function mock(call: (method: string, params: object) => unknown): Rpc {
  return { request: async <T>(method: string, params: object) => call(method, params) as T,
    reply: () => assert.fail(), unsupported: () => assert.fail() };
}

test('添加操作拒绝越界路径、任意工具 URI、大图、空目标和非法协作模式', () => {
  const send = { type: 'send', threadId: null, text: '' };
  const submit = (...attachments: unknown[]) => validAction({ ...send, attachments });
  assert.equal(submit({ type: 'folder', path: '工程/图 A' }), true);
  assert.equal(submit(), false);
  assert.equal(submit(...Array(17).fill({ type: 'app', id: 'x' })), false);
  for (const path of ['..', 'src/../a', '/etc/passwd', 'Z:/源代码', 'abc\\def', 'a\nb', 'foo//bar']) {
    assert.equal(submit({ type: 'file', path }), false);
    assert.equal(validQuery({ type: 'files', directory: path }), false);
  }
  assert.equal(validQuery({ type: 'files', directory: '', search: '菜单' }), true);
  assert.equal(validQuery({ type: 'files', directory: '', search: ' '.repeat(257) }), false);
  assert.equal(submit({ type: 'plugin', id: 'plugin://unknown' }), false);
  assert.equal(submit({ type: 'sketch', url: 'https://example.test/sketch.png' }), false);
  assert.equal(submit({ type: 'sketch', url: 'data:image/png;base64,iVBORw0KGgo' + 'a'.repeat(2800000) }), false);
  assert.equal(validAction({ ...send, text: '测试', plan: 'yes' }), false);
  assert.equal(validAction({ type: 'goal', objective: '   ', threadId: null }), false);
  assert.equal(validAction({ type: 'goal', objective: null, threadId: null }), false);
  assert.equal(validAction({ type: 'goal', objective: null, threadId: 'a' }), true);
});

test('浏览和搜索固定执行端根目录，目录仅作引用，文件替换成外部链接后禁止提交', async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'rc-file-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project');
  const folder = join(cwd, '子目录');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(dir, '外部.txt'), '私有');
  writeFileSync(join(folder, '文件.txt'), '不应展开');
  symlinkSync(dir, join(cwd, '越界'), 'dir');
  const rpc = mock((method, params) => {
    assert.equal(method, 'fuzzyFileSearch');
    assert.deepEqual(params, { roots: [folder], query: '文件', cancellationToken: null });
    return { files: [{ path: '文件.txt', match_type: 'file' }, { path: '../../外部.txt', match_type: 'file' }] };
  });
  const root = await files(rpc, cwd, { type: 'files', directory: '' });
  assert.deepEqual(root.items, [{ type: 'folder', path: '子目录' }]);
  const found = await files(rpc, cwd, { type: 'files', directory: '子目录', search: '文件' });
  assert.deepEqual(found.items, [{ type: 'file', path: '子目录/文件.txt' }]);
  const add = new Additions(rpc, cwd);
  const result = await add.input(null, '', [...root.items, ...found.items]);
  assert.equal(result.text, '文件夹 "子目录"\n文件 "子目录/文件.txt"');
  rmSync(join(folder, '文件.txt'));
  symlinkSync(join(dir, '外部.txt'), join(folder, '文件.txt'));
  await assert.rejects(add.input(null, '测试', found.items), /工程内/);
  await assert.rejects(files(rpc, cwd, { type: 'files', directory: '越界' }), /工程内/);
  await assert.rejects(add.input(null, '测试', [{ type: 'sketch', url: 'data:image/png;base64,iVBORw0KGgoA' }]), /格式无效/);
});

test('插件与应用读取去重、过滤、分页，提交时按会话核对目录并生成结构化提及', async () => {
  const calls: string[] = [];
  const rpc = mock((method, params) => {
    calls.push(method);
    if (method === 'plugin/installed') {
      assert.deepEqual(params, { cwds: ['/w'] });
      const p = { id: 'pages@market', name: 'pages', installed: true, enabled: true,
        interface: { displayName: 'Pages', shortDescription: '页面', websiteUrl: '不返回' } };
      return { marketplaces: [{ plugins: [p, p, { ...p, id: 'off', enabled: false },
        { ...p, id: 'other', installed: false }, { ...p, id: 'blocked', availability: 'DISABLED_BY_ADMIN' }] }] };
    }
    if (method === 'app/installed') throw Object.assign(new Error('方法不存在'), { code: -32601 });
    assert.equal(method, 'app/list');
    assert.ok('threadId' in params && params.threadId === 't1');
    const a = { id: 'app01', name: '工具', description: '说明', isEnabled: true, isAccessible: true };
    return 'cursor' in params && params.cursor ? { data: [a] }
      : { data: [{ ...a, id: 'off', isEnabled: false }, { ...a, id: 'locked', isAccessible: false }], nextCursor: 'p2' };
  });
  const add = new Additions(rpc, '/w');
  const plugins = () => add.catalog({ type: 'plugins', threadId: 't1' });
  const [p, , a] = await Promise.all([plugins(), plugins(), add.catalog({ type: 'apps', threadId: 't1' })]);
  assert.deepEqual(calls, ['plugin/installed', 'app/installed', 'app/list', 'app/list']);
  assert.deepEqual(p.items, [{ id: 'pages@market', type: 'plugin', name: 'Pages', description: '页面' }]);
  assert.deepEqual(a.items, [{ id: 'app01', type: 'app', name: '工具', description: '说明' }]);
  const result = await add.input('t1', '生成页面', [...p.items, ...a.items]);
  assert.deepEqual(result.input.slice(1), [
    { type: 'mention', name: 'Pages', path: 'plugin://pages@market' },
    { type: 'mention', name: '工具', path: 'app://app01' },
  ]);
  await assert.rejects(add.input('t2', '另一个会话', a.items), /无法使用/);
  await assert.rejects(add.input('t1', '已关闭', p.items, ['pages@market']), /无法使用/);
  await assert.rejects(add.input('t1', '未授权', [{ type: 'app', id: 'forged' }]), /无法使用/);
});

test('用户主动设置和清除目标不重复发言，恢复计划模式及目标，通知按会话路由', async t => {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'rc-goal-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const binding = join(cwd, 'index.json');
  const calls: string[] = [];
  const goal = { objective: '修复测试', status: 'active' };
  const rpc = mock((method, params) => {
    if (method === 'thread/start' && 'ephemeral' in params && params.ephemeral) {
      calls.push('自动标题');
      throw new Error('测试执行端不支持临时会话');
    }
    calls.push(method);
    if (method === 'thread/goal/set') {
      assert.deepEqual(params, { threadId: 't1', origin: 'user', ...goal });
      return { goal };
    }
    if (method === 'thread/goal/get') return { goal };
    if (method === 'thread/goal/clear') {
      assert.deepEqual(params, { threadId: 't1', origin: 'user' });
      return { cleared: true };
    }
    if (method === 'thread/turns/list') return { data: [] };
    if (method === 'thread/settings/update') {
      assert.deepEqual(params, { threadId: 't1', collaborationMode: { mode: 'plan',
        settings: { model: 'model', reasoning_effort: null, developer_instructions: null } } });
      return {};
    }
    return { thread: { id: 't1', cwd }, model: 'model', collaborationMode: { mode: 'plan' } };
  });
  const first = new Session(rpc, cwd, binding);
  await first.restore();
  await first.act({ type: 'goal', threadId: null, plan: true, objective: goal.objective });
  assert.deepEqual(calls, ['thread/start', 'thread/settings/update', 'thread/goal/set', '自动标题']);
  const next = new Session(rpc, cwd, binding);
  await next.restore();
  assert.deepEqual(next.state.goal, goal);
  assert.ok(next.idle, '不把快照中的目标误当成自己的活动任务');
  assert.ok(!calls.includes('thread/resume'));
  await next.act({ type: 'settings', threadId: 't1', turnId: null, plan: true });
  assert.equal(calls.filter(method => method === 'thread/resume').length, 1);
  assert.ok(!next.idle);
  assert.equal(next.state.plan, true);
  assert.deepEqual(next.state.goal, goal);
  next.event('thread/goal/cleared', { threadId: 'other' });
  assert.deepEqual(next.state.goal, goal);
  next.event('thread/goal/updated', { threadId: 't1', goal: { ...goal, status: 'complete' } });
  assert.equal(next.state.goal?.status, 'complete');
  await next.act({ type: 'goal', threadId: 't1', objective: null });
  assert.equal(next.state.goal, undefined);
});

test('优先使用可调用应用快照，忽略不可调用和停用项，元数据缺失时保留运行时名称', async () => {
  const rpc = mock((method, params) => {
    if (method === 'app/installed') {
      assert.deepEqual(params, { threadId: 't1' });
      const a = { id: 'app01', enabled: true, callable: true, runtimeName: 'Automations' };
      return { apps: [a, { ...a, id: 'app02', runtimeName: 'Hotline' },
        { ...a, id: 'off', enabled: false }, { ...a, id: 'none', callable: false }] };
    }
    assert.equal(method, 'app/read');
    assert.deepEqual(params, { threadId: 't1', appIds: ['app01', 'app02'] });
    return { apps: [{ id: 'app01', name: 'Automations', description: '管理自动任务' }] };
  });
  const result = await new Additions(rpc, '/w').catalog({ type: 'apps', threadId: 't1' });
  assert.deepEqual(result.items.map(x => [x.name, x.description]), [['Automations', '管理自动任务'], ['Hotline', '']]);
});
