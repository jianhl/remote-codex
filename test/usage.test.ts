import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { readUsage } from '../src/usage';
import { Session } from '../src/session';
import { validQuery } from '../src/protocol';
import type { Rpc } from '../src/rpc';

const login = { account: { type: 'chatgpt', email: 'secret@example.org', planType: 'plus' } };
const quota = { limitId: 'codex', primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1800000000 },
  secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1800001000 } };
const summary = { lifetimeTokens: 600, peakDailyTokens: 0, internal: 'secret' };

/** 记录请求名称和参数，确保不会隐式触发登录、切换账号或额度重置。 */
function mock(account: unknown, limits?: unknown, activity?: unknown) {
  const calls: [string, object][] = [];
  const answers: Record<string, unknown> = {
    'account/read': account, 'account/rateLimits/read': limits, 'account/usage/read': activity,
  };
  const rpc: Rpc = {
    async request<T>(method: string, params: object) {
      calls.push([method, params]);
      if (!answers[method]) throw new Error('secret error');
      return answers[method] as T;
    },
    reply() {}, unsupported() {},
  };
  return { rpc, calls };
}

test('只读账号查询保留真实的 0 和 100，移除账号隐私字段并兼容多组额度', async () => {
  const { rpc, calls } = mock(login, {
    accountId: 'secret', ordinaryUsageAllowed: false,
    rateLimits: quota, rateLimitsByLimitId: {
      codex: { ...quota, credits: { balance: '0', unlimited: false } },
      another: { limitName: '额外额度', primary: { usedPercent: 35 }, credits: { unlimited: true } },
    },
  }, { summary });
  const r = await readUsage(rpc);
  ok(r.status === 'ok');
  equal(r.allowed, false);
  equal(r.plan, 'plus');
  equal(r.groups.length, 2);
  equal(r.groups[0].balance, '0');
  equal(r.groups[1].unlimited, true);
  deepEqual(r.groups[0].windows.map(w => [w.usedPercent, w.minutes, w.resetsAt]),
    [[0, 300, 1800000000], [100, 10080, 1800001000]]);
  equal(r.lifetimeTokens, 600);
  equal(r.peakDailyTokens, 0);
  equal(JSON.stringify(r).includes('secret'), false);
  deepEqual(calls, [['account/read', { refreshToken: false }],
    ['account/rateLimits/read', { excludeResetCreditDetails: true }], ['account/usage/read', {}]]);
});

test('旧版单组额度和统计查询可分别失败，缺失值不补成 0%', async () => {
  const one = await readUsage(mock(login, { rateLimitsByLimitId: {}, rateLimits: {
    primary: { usedPercent: 23.5 }, secondary: { usedPercent: null },
  } }).rpc);
  ok(one.status === 'ok');
  equal(one.groups[0].windows.length, 1);
  equal(one.groups[0].windows[0].usedPercent, 23.5);
  equal(one.lifetimeTokens, undefined);
  const partial = await readUsage(mock(login, undefined, { summary }).rpc);
  ok(partial.status === 'ok');
  equal(partial.limitError, true);
  equal(partial.lifetimeTokens, 600);
  deepEqual(partial.groups, []);
  equal(JSON.stringify(partial).includes('secret'), false);
});

test('未登录、密钥和自定义提供商不请求 ChatGPT 额度，账号读取错误不泄露细节', async () => {
  for (const [account, status] of [
    [{ account: null, requiresOpenaiAuth: true }, 'signedOut'],
    [{ account: null, requiresOpenaiAuth: false }, 'provider'],
    [{ account: { type: 'apiKey' } }, 'apiKey'],
    [{ account: { type: 'amazonBedrock' } }, 'provider'],
    [undefined, 'error'],
  ] as const) {
    const { rpc, calls } = mock(account);
    deepEqual(await readUsage(rpc), { type: 'usage', status });
    equal(calls.length, 1);
  }
  ok(validQuery({ type: 'usage' }));
  equal(validQuery({ type: 'account/login/start' }), false);
});

test('同时打开合并在途请求，手动刷新重新查询，结果不写入历史和共享快照', async () => {
  const { rpc, calls } = mock(login, { rateLimits: quota }, { summary });
  const session = new Session(rpc, '/tmp', '/dev/null/unused');
  session.state.ready = true;
  const before = JSON.stringify(session.state);
  const query = () => session.query({ type: 'usage' });
  const [first, second] = await Promise.all([query(), query()]);
  deepEqual(first, second);
  equal(calls.length, 3);
  await query();
  equal(calls.length, 6);
  equal(JSON.stringify(session.state), before);
});
