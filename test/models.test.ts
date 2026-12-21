import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readModels, validateSelection } from '../src/models';
import { Session } from '../src/session';
import { validAction } from '../src/protocol';
import type { Rpc } from '../src/rpc';

const model = {
  model: 'example', displayName: '测试模型', isDefault: true, defaultReasoningEffort: 'medium',
  supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(reasoningEffort => ({ reasoningEffort })),
  serviceTiers: [{ id: 'priority', name: 'Fast', description: '更快' }],
};
function mock(handle: (method: string, params: object) => unknown): Rpc {
  return { request: async <T>(method: string, params: object) => handle(method, params) as T,
    reply() { assert.fail('不应提交审批'); }, unsupported() { assert.fail('不应调用未支持的协议'); } };
}

test('模型目录分页、去重、过滤隐藏项并仅返回工程设置白名单', async () => {
  const rpc = mock((method, params) => {
    if (method === 'config/read') {
      assert.deepEqual(params, { cwd: '/project', includeLayers: false });
      return { config: { model: 'example', model_reasoning_effort: 'max', service_tier: 'fast', token: 'private' } };
    }
    assert.equal(method, 'model/list');
    if ('cursor' in params && params.cursor === 'next') return { data: [model, { model: 'old', additionalSpeedTiers: ['fast'] }] };
    return { data: [model, { model: 'hidden', hidden: true }], nextCursor: 'next' };
  });
  const result = await readModels(rpc, '/project');
  assert.deepEqual(result.defaults, { model: 'example', effort: 'max', serviceTier: 'priority' });
  assert.deepEqual(result.models.map(m => m.id), ['example', 'old']);
  assert.equal(result.models[0].efforts.length, 6);
  assert.equal(result.models[1].tiers?.[0].id, 'priority');
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.throws(() => validateSelection(result, 'hidden'), /模型/);
  assert.throws(() => validateSelection(result, 'old', 'max'), /强度/);
  assert.throws(() => validateSelection(result, 'example', 'max', 'missing'), /速度/);
});

test('不支持 config/read 时仍可选择模型，错误的分页游标不会造成死循环', async () => {
  const get = (cursor: string | null) => mock(method => {
    if (method === 'config/read') throw new Error('旧版 CLI');
    return { data: [model], nextCursor: cursor };
  });
  const result = await readModels(get(null), '/project');
  assert.equal(result.defaults, undefined);
  assert.equal(result.models[0].id, 'example');
  await assert.rejects(readModels(get('broken'), '/project'), /重复/);
});

test('模型设置随当前会话同步，保留标准速度的 null，拒绝无效设置且发送失败不覆盖已生效值', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'remote-model-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const requests: object[] = [];
  const thread = { id: 'thread', cwd };
  const session = new Session(mock((method, params) => {
    if (method === 'config/read') return { config: {} };
    if (method === 'model/list') return { data: [model] };
    if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/read')
      return { thread, model: model.model, reasoningEffort: 'medium', serviceTier: null };
    if (method === 'thread/turns/list') return { data: [] };
    assert.equal(method, 'turn/start');
    requests.push(params);
    if (requests.length === 3) throw new Error('提交未完成');
    return { turn: { id: String(requests.length), status: 'completed', items: [] } };
  }), cwd, join(cwd, 'index'));
  await session.restore();
  const send = { type: 'send', text: '运行', threadId: null, model: 'example', effort: 'max', serviceTier: 'priority' } as const;
  assert.ok(validAction(send));
  for (const serviceTier of ['a'.repeat(65), {}, false, '', ['priority']])
    assert.equal(validAction({ ...send, serviceTier }), false);
  await assert.rejects(session.act({ ...send, effort: 'unknown' }), /强度/);
  assert.equal(session.state.threadId, null);
  await session.act(send);
  const id = (requests[0] as { clientUserMessageId: string }).clientUserMessageId;
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(requests[0], { threadId: 'thread', additionalContext: {}, clientUserMessageId: id, input: [{ type: 'text', text: '运行', text_elements: [] }],
    model: 'example', effort: 'max', serviceTier: 'priority' });
  const active = () => [session.state.model, session.state.effort, session.state.serviceTier];
  assert.deepEqual(active(), ['example', 'max', 'priority']);
  const change = { model: 'example', effort: 'high', serviceTier: 'priority' };
  session.event('thread/settings/updated', { threadId: 'other', threadSettings: change });
  assert.equal(session.state.effort, 'max');
  session.event('thread/settings/updated', { threadId: thread.id, threadSettings: change });
  assert.equal(session.state.effort, 'high');
  await session.act({ ...send, threadId: thread.id, effort: 'low', serviceTier: null });
  assert.equal((requests[1] as typeof send).serviceTier, null);
  assert.deepEqual(active(), ['example', 'low', null]);
  session.event('thread/settings/updated', { threadId: thread.id,
    threadSettings: { model: model.model, effort: 'low', serviceTier: 'default' } });
  assert.deepEqual(active(), ['example', 'low', null]);
  await assert.rejects(session.act({ ...send, threadId: thread.id }), /提交未完成/);
  assert.deepEqual(active(), ['example', 'low', null]);
  await session.act({ type: 'switch', threadId: null });
  assert.deepEqual(active(), ['', undefined, undefined]);
  await session.act({ type: 'switch', threadId: thread.id });
  // 同一后台重新选中已加载线程，保留最后确认的设置，不重新 resume 为默认值。
  assert.deepEqual(active(), ['example', 'low', null]);
});
