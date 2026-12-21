import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as vscode from 'vscode';
import { Approvals } from '../src/approvals';
import { additionalContext, RecentEditors, selectionLimit, validIde } from '../src/ideContext';
import { appServerArgs, clientCapabilities, type Rpc } from '../src/rpc';
import { accessFrom, startOptions } from '../src/settings';
import { validAction, type State, type Id } from '../src/protocol';
import { elicitation, formResult } from '../src/elicitation';
import { bridgeForProject, installBridge, setBridgeEnabled } from '../src/runtime';

test('启动顺序、MCP 表单能力和权限配置匹配目标 CLI，默认不覆盖执行端配置', () => {
  const expected = ['-c', 'features.code_mode_host=true', '-c', 'features.windows_sandbox_service=true', 'app-server'];
  assert.deepEqual(appServerArgs(), expected);
  assert.deepEqual(appServerArgs(true), [...expected, '--analytics-default-enabled']);
  assert.deepEqual(clientCapabilities.extensions, { 'openai/elicitation': { form: {} } });
  assert.equal(clientCapabilities.mcpServerOpenaiFormElicitation, true);
  assert.equal(clientCapabilities.requestAttestation, false);
  assert.deepEqual(startOptions('/x', {}), { cwd: '/x', threadSource: 'user' });
  assert.deepEqual(startOptions('/x', { access: 'ask', model: 'm' }), { cwd: '/x', threadSource: 'user', model: 'm',
    permissions: ':workspace', runtimeWorkspaceRoots: ['/x'], approvalsReviewer: 'user', approvalPolicy: 'on-request' });
  assert.equal(accessFrom({ sandbox: { type: 'workspaceWrite' }, activePermissionProfile: { id: 'team' },
    approvalPolicy: 'on-request' }), 'custom');
});

test('SSH 和 WSL 只继承主动启用且匹配当前 CODEX_HOME 的启动器', { skip: process.platform !== 'linux' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'rc-bridge-'));
  const base = join(root, 'official');
  const old = process.env.CODEX_HOME;
  t.after(() => {
    if (old) process.env.CODEX_HOME = old;
    else delete process.env.CODEX_HOME;
    rmSync(root, { recursive: true, force: true });
  });
  process.env.CODEX_HOME = join(root, 'testA');
  const bridge = installBridge(process.execPath, 'test', __filename, base);
  assert.equal(bridgeForProject(undefined, base), undefined);
  setBridgeEnabled(true, base);
  assert.equal(bridgeForProject(undefined, base), bridge);
  assert.equal(bridgeForProject('/another/cli', base), undefined);
  process.env.CODEX_HOME = join(root, 'testB');
  assert.equal(bridgeForProject(undefined, base), undefined);
  installBridge('/bin/sh', 'testB', __filename, base);
  setBridgeEnabled(true, base);
  assert.equal(bridgeForProject('/bin/sh', base), bridge);
  process.env.CODEX_HOME = join(root, 'testA');
  assert.equal(bridgeForProject(process.execPath, base), bridge);
  assert.equal(bridgeForProject('/bin/sh', base), undefined);
  setBridgeEnabled(false, base);
  assert.equal(bridgeForProject(undefined, base), undefined);
});

test('编辑器只提供同一工程的活动选区和最近五个路径，关闭、切工程、外指链接均不泄露内容', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-context-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  mkdirSync(root);
  const tabs: object[] = [];
  const editors = new RecentEditors();
  const window = { tabGroups: { all: [{ tabs }] }, visibleTextEditors: [] as vscode.TextEditor[] };
  // VS Code 入口 resolveTarget 会解析根目录。macOS 的临时目录可能通过 /var 指向 /private/var。
  // 标签仍传原始 URI，这样既能识别工程内文件，也保留对指向工程外的链接的校验。
  const local = realpathSync(root);
  const capture = () => editors.capture(local, window as unknown as typeof vscode.window);
  function open(file: string) {
    const uri = { scheme: 'file', fsPath: file };
    const selection = { start: 0, end: selectionLimit + 1, isEmpty: false, with: (start: number, end: number) => ({ start, end }) };
    const editor = { selection, document: { uri, offsetAt: Number, positionAt: Number,
      getText: (range: typeof selection) => '选'.repeat(range.end) } } as unknown as vscode.TextEditor;
    editors.remember(editor);
    tabs.push({ input: { uri } });
    window.visibleTextEditors = [editor];
  }
  for (let k = 0; k < 6; k++) {
    const name = join(root, k + '.txt');
    writeFileSync(name, '未选中的完整正文不能被传入');
    open(name);
  }
  const captured = capture();
  assert.deepEqual(captured.openTabs, ['5.txt', '4.txt', '3.txt', '2.txt', '1.txt']);
  assert.equal(captured.selection?.length, selectionLimit);
  assert.equal(validIde(captured), true);
  const ctx = additionalContext(captured).ide_context!;
  assert.equal(ctx.name, 'ide_context');
  assert.equal(ctx.kind, 'untrusted');
  assert.ok(ctx.value.includes('Active file: 5.txt') && ctx.value.includes('Active selection of the file:'));
  assert.ok(!ctx.value.includes(root));
  tabs.pop();
  window.visibleTextEditors = [];
  assert.equal(capture().selection, undefined);
  assert.ok(!capture().openTabs.includes('5.txt'));
  writeFileSync(join(dir, 'outside'), 'outside');
  symlinkSync(join(dir, 'outside'), join(root, 'external'));
  open(join(root, 'external'));
  assert.equal(capture().activeFile, undefined);
  assert.equal(capture().selection, undefined);
  assert.ok(!capture().openTabs.includes('external'));
  assert.deepEqual(additionalContext(), {});
  assert.equal(validIde({ activeFile: '../x', openTabs: [] }), false);
  assert.equal(validIde({ selection: 'x', openTabs: [] }), false);
});

function approvals(shared = false) {
  const s: State = { cwd: '/demo', threadId: 't', shared, ready: true, pid: 1, model: 'm', approvals: [], history: [],
    turnId: 'v', tasks: [{ id: 'v', status: 'inProgress', entries: [] }], notice: '' };
  const replies: [Id, object][] = [];
  const rpc: Rpc = { async request() { throw new Error('无需访问模型'); },
    reply(id, reply) { replies.push([id, reply]); }, unsupported() { assert.fail('不应截断官方请求'); } };
  const a = new Approvals(rpc, () => {});
  return { s, a, replies };
}

const question = { id: 'answer', question: '选哪个', header: '标题', isSecret: false, isOther: false,
  options: [{ label: '甲', description: '第一个选项' }] };
const command = { threadId: 't', turnId: 'v', command: 'echo test' };

test('未上报设置以及共享官方线程时，关窗不授权、不代选，非阻塞提问 90 秒后回空', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const shared of [false, true]) {
    const { a, s, replies } = approvals(shared);
    if (shared) a.presence({ type: 'presence', visible: true, approvalMode: 'automatic', decision: 'accept', timeoutSeconds: 1 });
    a.receive(s, 'item/commandExecution/requestApproval', command, 0);
    a.receive(s, 'item/tool/requestUserInput', { ...command, questions: [question], isBlocking: true }, 1);
    a.receive(s, 'item/tool/requestUserInput', { ...command, questions: [question], isBlocking: false }, 2);
    a.presence();
    assert.equal(s.approvals.length, 3);
    assert.equal(s.approvals[0].deadline, undefined);
    assert.equal(s.approvals[1].deadline, undefined);
    assert.equal(a.replyTimeout(s), undefined);
    t.mock.timers.tick(89999);
    assert.deepEqual(replies, []);
    t.mock.timers.tick(1);
    assert.deepEqual(replies, [[2, { answers: {} }]]);
    a.act(s, { type: 'answer', token: s.approvals[1].token, answers: ['甲'] });
    a.act(s, { type: 'decide', token: s.approvals[0].token, decision: 'accept' });
    assert.equal(replies.length, 3);
  }
});

test('审批严格绑定服务器提供的选项，手工保存规则不可替换内容，本人确认只给一次性授权', () => {
  const { a, s, replies } = approvals();
  const rule = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['echo', 'test'] } };
  const method = 'item/commandExecution/requestApproval';
  const shared = approvals(true);
  shared.a.receive(shared.s, method, { ...command, availableDecisions: [] }, 7);
  assert.equal(shared.s.approvals.length, 0);
  assert.match(shared.s.notice, /官方侧栏/);
  assert.deepEqual(shared.replies, []);
  const params = { ...command, availableDecisions: ['acceptForSession', rule, 'cancel'] };
  a.receive(s, method, params, 8);
  assert.deepEqual(s.approvals[0].options?.map(o => o.label), ['本会话允许', '允许并保存命令规则', '拒绝', '取消任务']);
  const token = s.approvals[0].token;
  assert.throws(() => a.act(s, { type: 'decide', token, decision: 'accept' }));
  assert.throws(() => a.act(s, { type: 'approvalOption', token, index: 7 }));
  assert.equal(validAction({ type: 'approvalOption', token, index: -1 }), false);
  a.act(s, { type: 'approvalOption', token, index: 1 });
  assert.deepEqual(replies, [[8, { decision: rule }]]);
  assert.throws(() => a.act(s, { type: 'approvalOption', token, index: 1 }));
  a.receive(s, method, { ...params, kind: 'humanCommand', availableDecisions: ['accept', rule, 'acceptForSession', 'decline'] }, 9);
  assert.deepEqual(s.approvals[0].options?.map(o => o.label), ['允许本次', '拒绝']);
  a.withdraw(s, 'v');
  a.receive(s, 'item/permissions/requestApproval', { ...command, permissions: { network: { enabled: true } } }, 10);
  a.act(s, { type: 'approvalOption', token: s.approvals[0].token, index: 1 });
  assert.deepEqual(replies[1], [10, { permissions: { network: { enabled: true } }, scope: 'session' }]);
});

test('标准和扩展 MCP 表单均校验类型、范围、枚举、数组和必填项，跨窗口只有一份答复', () => {
  const fields = { name: { type: 'string', minLength: 1 }, count: { type: 'integer', minimum: 1, maximum: 7 },
    active: { type: 'boolean' }, region: { type: 'string', enum: ['cn', 'jp'] },
    tags: { type: 'array', items: { anyOf: [{ const: 'red', title: '红色' }] }, minItems: 1 } };
  const requestedSchema = { type: 'object', properties: fields, required: Object.keys(fields) };
  for (const mode of ['form', 'openai/form', 'openaiForm']) {
    const { a, s, replies } = approvals(true);
    const p = { threadId: 't', serverName: 'demo', mode, requestedSchema, message: '请选择' };
    a.receive(s, 'mcpServer/elicitation/request', p, 1);
    a.receive(s, 'mcpServer/elicitation/request', p, 1);
    assert.equal(s.approvals.length, 1);
    const token = s.approvals[0].token;
    const action = { type: 'elicit', token, action: 'accept' } as const;
    assert.throws(() => a.act(s, { type: 'decide', token, decision: 'accept' }));
    for (const [index, bad] of [null, 8, 'true', 'us', ['bogus']].entries()) {
      const values = ['小明', 2, false, 'cn', ['red']];
      assert.throws(() => a.act(s, { ...action, values: values.with(index, bad!) }));
    }
    assert.deepEqual(replies, []);
    a.act(s, { ...action, values: ['小明', 2, false, 'cn', ['red']] });
    assert.deepEqual(replies, [[1, { action: 'accept', content: { name: '小明', count: 2, active: false,
      region: 'cn', tags: ['red'] }, _meta: null }]]);
    assert.throws(() => a.act(s, { ...action, action: 'decline' }));
  }
});

test('外部链接、身份核验、无 turnId 和 MCP 超时均不能被自动批准', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { s, a, replies } = approvals();
  const mode = 'url';
  for (const url of ['file:///etc', 'command:run', 'https://user@host/']) assert.ok(elicitation({ mode, url }).officialOnly);
  for (const p of [{ minLength: -1 }, { minLength: 4, maxLength: 3 }, { format: 'unsupported' }]) {
    const requestedSchema = { type: 'object', properties: { x: { type: 'string', ...p } } };
    assert.ok(elicitation({ mode: 'form', requestedSchema }).officialOnly);
  }
  const user = elicitation({ mode: 'openai/userVerification' });
  assert.throws(() => formResult(user, 'accept'));
  assert.deepEqual(formResult(user, 'cancel'), { action: 'cancel', content: null, _meta: null });
  a.receive(s, 'mcpServer/elicitation/request', { mode, url: 'https://example.com', _meta: { autoResolutionMs: 5000 } }, 7);
  assert.equal(s.approvals[0].form?.url, 'https://example.com/');
  a.withdraw(s, 'v');
  assert.equal(s.approvals.length, 1);
  t.mock.timers.tick(5000);
  assert.deepEqual(replies, [[7, { action: 'decline', content: null, _meta: null }]]);
});
