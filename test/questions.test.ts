import { deepEqual, equal, match, ok, throws } from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Approvals } from '../src/approvals';
import { replyOptions, Replies } from '../src/replies';
import { changeSummary } from '../src/changes';
import { validAction, validPresence, type Question, type State } from '../src/protocol';
import type { Rpc } from '../src/rpc';

const message = '需要你在账号页面操作。\n\n1. 请点 [创建 GitHub 空仓库](https://github.com/new)，保留私有设置。\n'
  + '2. 请登录 [Marketplace 管理页](https://marketplace.visualstudio.com/manage)，创建或选择发布者。\n\n哪一步完成了都可以告诉我。';
const question: Question = { id: 'format', question: '使用哪种格式？', header: '格式', isOther: true, isSecret: false,
  options: [{ label: '短', description: '简要' }, { label: '长', description: '详细' }] };

function setup() {
  const s: State = { cwd: '/demo', threadId: 'a', ready: true, pid: 1, model: 'example', approvals: [], history: [],
    turnId: 'v', tasks: [{ id: 'v', status: 'inProgress', entries: [] }], notice: '' };
  const requests: { method: string; params: object }[] = [];
  const results: object[] = [];
  const rpc: Rpc = {
    async request<T>(method: string, params: object) {
      requests.push({ method, params });
      if (method === 'thread/start') return { thread: { id: 'temp', ephemeral: true } } as T;
      if (method === 'turn/start') return { turn: { id: 'pick' } } as T;
      return {} as T;
    },
    reply(id, response) { results.push({ id, response }); },
    unsupported() { throw new Error('不应调用工具'); },
  };
  const approvals = new Approvals(rpc, () => {});
  const model = approvals.model;
  const complete = (choices: unknown[]) => model.event('turn/completed', { threadId: 'temp',
    turn: { id: 'pick', status: 'completed', items: [{ id: 'm', type: 'agentMessage', text: JSON.stringify({ choices }) }] } });
  return { s, requests, results, model, complete, approvals };
}

test('仅明确要求选择的列表生成卡片，保留原生问题，过滤引用、代码块和操作总结', () => {
  const options = (text: string) => replyOptions({ id: 'message', kind: 'assistant', text });
  deepEqual(options(message)?.questions[0].options?.map(o => o.label), ['创建 GitHub 空仓库', '登录 Marketplace 管理页']);
  equal(options('选哪一种？\n\n- 标准\n- 快速')?.questions[0].question, '选哪一种？');
  for (const text of ['已完成\n1. 开发\n2. 测试', '如果你想，我还可以继续。\n1. 完成\n2. 验证',
    '请选择\n\n~~~\n1. a\n2. b\n~~~', '> 请选择\n> 1. a\n> 2. b', '请选择\n1. a\n   - b\n2. c']) equal(options(text), undefined);
  const native = replyOptions({ id: 'm', kind: 'assistant', text: '',
    questions: [{ title: '选项', options: ['甲', '乙'] }, { title: '备注' }] });
  equal(native?.questions.length, 2);
  equal(native?.questions[1].options, null);
});

test('模型选择只接受题目中存在的序号，秘密和自由文本不发给模型，0 代表跳过', async () => {
  const { s, requests, model, complete } = setup();
  const ask = async (choices: unknown[]) => {
    const p = model.choose(s, [question, { ...question, isSecret: true, question: '私密信息' },
      { ...question, question: '自由文本', options: null }], new AbortController().signal, 'submit');
    await delay(0);
    ok(complete(choices));
    return p;
  };
  deepEqual(await ask([2]), ['长', null, null]);
  deepEqual(await ask([0]), [null, null, null]);
  for (const invalid of [[3], ['1'], [1, 1], [{ label: '长' }]]) equal(await ask(invalid), undefined);
  const log = JSON.stringify(requests);
  ok(!log.includes('私密信息') && !log.includes('自由文本'));
  ok(log.includes('"isolatedDynamicTools":true') && log.includes('"ephemeral":true'));
  equal(requests.at(-1)?.method, 'thread/unsubscribe');
});

test('超时按原顺序提交各题首项，忽略推荐标记、空标签、敏感题与手写题，不调用模型', async () => {
  const { s, results, requests, approvals } = setup();
  const presence = { type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 0.01, decision: 'accept' } as const;
  approvals.presence(presence);
  const questions = [
    { ...question, options: [{ label: '简短 ', description: '' }, { label: '详细（推荐）', description: '' }] },
    { ...question, id: 'empty', options: [{ label: ' ', description: '' }, { label: '英文', description: '' }] },
    { ...question, id: 'secret', isSecret: true }, { ...question, id: 'text', options: null },
  ];
  approvals.receive(s, 'item/tool/requestUserInput', { turnId: 'v', questions }, 4);
  const card = s.approvals[0];
  equal(card.autoSelect, true);
  match(card.defaultLabel!, /自动提交第 1 项/);
  deepEqual(results, []);
  approvals.presence({ ...presence, autoSelectMode: 'model' });
  await delay(30);
  deepEqual(results, [{ id: 4, response: { answers: {
    format: { answers: ['简短 '] }, empty: { answers: ['英文'] },
  } } }]);
  equal(requests.length, 0);
  equal(s.approvals.length, 0);
  match(s.autoResult!, /等待超时.*已提交第 1 项.*跳过其余/);
  throws(() => approvals.act(s, { token: card.token, type: 'answer', answers: null }), /已处理/);
});

test('工具问题在超时前人工选择、跳过或撤回时取消自动提交', async () => {
  const { s, results, requests, approvals } = setup();
  approvals.presence({ type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 0.005, decision: 'decline' });
  for (const id of [1, 2, 3]) {
    approvals.receive(s, 'item/tool/requestUserInput', { turnId: 'v', questions: [question] }, id);
    if (id === 3) approvals.withdraw(s, undefined, id);
    else approvals.act(s, { token: s.approvals[0].token, type: 'answer', answers: id === 1 ? ['长'] : null });
  }
  await delay(20);
  deepEqual(results, [{ id: 1, response: { answers: { format: { answers: ['长'] } } } },
    { id: 2, response: { answers: {} } }]);
  equal(requests.length, 0);
  equal(s.autoResult, undefined);
});

test('求推荐期间手动答复或撤回只会取消临时线程，迟到的推荐无效', async () => {
  for (const withdraw of [false, true]) {
    const { s, results, approvals, complete, requests } = setup();
    approvals.presence({ type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 0.001, decision: 'accept', autoSelectMode: 'model' });
    approvals.receive(s, 'item/tool/requestUserInput', { turnId: 'v', questions: [question] }, 12);
    const card = s.approvals[0];
    await delay(15);
    ok(card.choosing);
    if (withdraw) approvals.withdraw(s, undefined, 12);
    else approvals.act(s, { token: card.token, type: 'answer', answers: ['自定'] });
    await delay(0);
    equal(complete([1]), false);
    equal(s.approvals.length, 0);
    deepEqual(results, withdraw ? [] : [{ id: 12, response: { answers: { format: { answers: ['自定'] } } } }]);
    deepEqual(requests.find(r => r.method === 'turn/interrupt')?.params, { threadId: 'temp', turnId: 'pick' });
    equal(s.autoResult, undefined);
  }
});

test('模型不可用时明确标明回退，关闭自动选择不创建模型请求', async () => {
  const presence = { type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 1, decision: 'accept' } as const;
  equal(validPresence({ ...presence, autoSelect: 'yes' }), false);
  equal(validPresence({ ...presence, autoSelectMode: 'bad' }), false);
  equal(validPresence({ ...presence, autoSelectMode: 'first' }), true);
  for (const autoSelect of [true, false]) {
    const { s, approvals, requests, results, complete } = setup();
    approvals.presence({ ...presence, autoSelect, autoSelectMode: 'model', timeoutSeconds: 0.001 });
    if (!autoSelect) equal(approvals.replyTimeout(s), undefined);
    approvals.receive(s, 'item/tool/requestUserInput', { turnId: 'v', questions: [question] }, 3);
    await delay(15);
    if (autoSelect) { complete([5]); await delay(0); match(s.autoResult!, /模型不可用/); }
    else equal(requests.length, 0);
    deepEqual(results, [{ id: 3, response: { answers: { format: { answers: ['短'] } } } }]);
  }
});

test('普通回复只在确认后转为新消息，关闭和查看历史不会触发推理', async () => {
  const { s, model, requests } = setup();
  const replies = new Replies(model, () => {});
  s.turnId = null;
  s.tasks[0].status = 'completed';
  s.tasks[0].entries.push({ id: 'text', kind: 'assistant', text: message });
  replies.show(s);
  const token = s.replyCard!.token;
  equal(s.replyCard!.deadline, undefined);
  equal(replies.response(s, token, ['创建 GitHub 空仓库']), '请先处理上面第 1 项。');
  equal(replies.response(s, token, ['手动反馈']), '手动反馈');
  equal(validAction({ type: 'reply', token, answers: [123] }), false);
  replies.response(s, token, null);
  throws(() => replies.response(s, token, ['迟到消息']), /已处理/);
  replies.show(s, { delay: 10, mode: 'model' });
  replies.clear(s);
  await delay(20);
  equal(requests.length, 0);
});

test('普通列表到时只选中第一项，保留同一令牌和确认机会，不发新消息', async () => {
  const { s, model, requests, approvals } = setup();
  approvals.presence({ type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 0.005, decision: 'accept' });
  const replies = new Replies(model, () => {});
  s.turnId = null;
  s.tasks[0].status = 'completed';
  s.tasks[0].entries.push({ id: 'text', kind: 'assistant', text: message });
  replies.show(s, approvals.replyTimeout(s));
  const card = s.replyCard!;
  ok(card.deadline);
  equal(card.suggested, undefined);
  await delay(20);
  equal(card.deadline, undefined);
  deepEqual(card.suggested, ['创建 GitHub 空仓库']);
  equal(requests.length, 0);
  equal(s.turnId, null);
  replies.show(s, approvals.replyTimeout(s));
  equal(s.replyCard, card);
  equal(replies.response(s, card.token, ['登录 Marketplace 管理页']), '请先处理上面第 2 项。');
});

test('普通选择题输入后关闭超时，最后一个窗口离开则立即选中第一项，历史不受影响', async () => {
  const { s, model, requests } = setup();
  const replies = new Replies(model, () => {});
  s.turnId = null;
  s.tasks[0].status = 'completed';
  s.tasks[0].entries.push({ id: 'text', kind: 'assistant', text: message });
  replies.show(s, { delay: 5, mode: 'first' });
  const card = s.replyCard!;
  replies.edit(s, card.token);
  replies.show(s, { delay: 5, mode: 'first' });
  await delay(20);
  equal(card.deadline, undefined);
  equal(card.suggested, undefined);
  replies.unattended(s);
  deepEqual(card.suggested, ['创建 GitHub 空仓库']);
  equal(requests.length, 0);
  replies.clear(s);
  replies.show(s);
  replies.unattended(s);
  equal(s.replyCard?.suggested, undefined);
});

test('已经开始的模型选择也会被输入打断，未提交文字不会送给模型', async () => {
  const { s, approvals, complete, results } = setup();
  approvals.presence({ type: 'presence', approvalMode: 'automatic', visible: true, timeoutSeconds: 0.001, decision: 'accept', autoSelectMode: 'model' });
  approvals.receive(s, 'item/tool/requestUserInput', { turnId: 'v', questions: [question] }, 1);
  const q = s.approvals[0];
  await delay(15);
  ok(q.choosing);
  approvals.edit(s, q.token);
  await delay(0);
  equal(complete([2]), false);
  equal(q.choosing, false);
  equal(q.deadline, undefined);
  deepEqual(results, []);
  approvals.act(s, { type: 'answer', token: q.token, answers: ['自定'] });
  deepEqual(results, [{ id: 1, response: { answers: { format: { answers: ['自定'] } } } }]);
});

test('变更汇总跟踪改名、排除未完成项，缺失文件仍按已有编辑计数', () => {
  const data = changeSummary([{ id: 't', status: 'completed', entries: [
    { id: 'a', kind: 'files', text: '', status: 'completed', changes: [
      { path: 'x', kind: { type: 'add' }, diff: '1\n2\n' },
      { path: '/demo/x', kind: { type: 'update', move_path: 'y' }, diff: '@@ -2 +2 @@\n-2\n+3\n' },
      { path: 'y', kind: { type: 'delete' }, diff: '1\n3\n' }] },
    { id: 'b', kind: 'files', text: '', status: 'failed', changes: [{ path: 'z', diff: 'abc' }] },
  ] }], '/demo');
  deepEqual([data.files, data.edits.length, data.added, data.removed], [1, 3, 3, 3]);
});
