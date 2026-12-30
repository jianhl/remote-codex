import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { decodeChat, encodeChat, suggestedFileName } from '../src/chatFile';
import { exportChat, importChat } from '../src/chatTransfer';
import { chatFileLimit, validAction, validQuery, type ChatTranscript } from '../src/protocol';
import type { Rpc } from '../src/rpc';
import { startOptions } from '../src/settings';

const chat: ChatTranscript = {
  title: '修复 / 预览 🌲',
  turns: [
    [{ role: 'user', text: '  保留空白\n## Codex\n' },
      { role: 'assistant', phase: 'commentary', text: '正在检查' },
      { role: 'user', text: '同时处理中文' },
      { role: 'assistant', phase: 'final_answer', text: '示例\n\n```md\n\n<!-- remote-codex:turn -->\n## 用户\n\n正文\n```\n' }],
    [{ role: 'user', text: '继续' }, { role: 'assistant', text: '\\<!-- remote-codex:message -->\n已完成\n' }],
  ],
};

test('Markdown 和 JSON 保留轮次、追加指令、角色、代码块内的同名分隔符和正文空白', () => {
  const file = suggestedFileName(chat.title);
  assert.equal(file, '修复 _ 预览 🌲.rcchat');
  assert.equal(suggestedFileName('CON'), '_CON.rcchat');
  assert.equal(suggestedFileName('...'), 'Remote Codex.rcchat');
  assert.doesNotMatch(suggestedFileName('../a\\b:c?*'), /[\\/:?*]/);
  const md = encodeChat(chat, 'legacy.md').toString();
  assert.ok(md.startsWith('# ' + chat.title));
  assert.match(md, /## 用户/);
  assert.match(md, /## Codex/);
  assert.deepEqual(decodeChat(Buffer.from('\uFEFF' + md.replaceAll('\n', '\r\n')), 'copy.MARKDOWN'), chat);
  assert.deepEqual(decodeChat(encodeChat(chat, 'copy.json'), 'copy.json'), chat);
  const plain = '# 方案\n\n## 用户\n\n正文';
  assert.deepEqual(decodeChat(Buffer.from(plain), '笔记.md'),
    { title: '方案', turns: [[{ role: 'user', text: plain }]] });
});

test('导入拒绝无效角色、损坏记录、超限数据，额外权限、命令和路径不会进入请求', () => {
  assert.ok(validQuery({ type: 'exportChat', threadId: 'source' }));
  assert.ok(!validQuery({ type: 'exportChat', threadId: '' }));
  assert.ok(validAction({ type: 'importChat', chat }));
  for (const data of [null, {}, { title: 'x', turns: [] }, { ...chat, title: '换\n行' },
    { ...chat, turns: [[{ role: 'assistant', text: '没有用户发言' }]] },
    ...[{ role: 'system' }, { role: 'tool' }, { text: '\0' }, { text: '' }, { phase: 'invalid' }].map(patch =>
      ({ ...chat, turns: [[{ role: 'user', text: 'x', ...patch }]] }))]) {
    assert.ok(!validAction({ type: 'importChat', chat: data }));
    assert.throws(() => decodeChat(Buffer.from(JSON.stringify({ version: 1, ...data })), 'bad.json'));
  }
  assert.throws(() => decodeChat(Buffer.from('{'), 'bad.json'), /JSON/);
  assert.throws(() => decodeChat(Buffer.from(' '), 'bad.md'), /无效/);
  assert.throws(() => decodeChat(Buffer.from('# x\n\n<!-- remote-codex:turn -->'), 'bad.md'), /无效/);
  assert.throws(() => decodeChat(Buffer.from([255]), 'bad.md'), /UTF-8/);
  assert.throws(() => decodeChat(Buffer.alloc(chatFileLimit + 1), 'long.md'), /MiB/);
  assert.throws(() => encodeChat(chat, 'bad.txt'), /Markdown/);
  const untrusted = { version: 1, title: '新会话', cwd: '/elsewhere', access: 'full',
    turns: [[{ role: 'user', text: 'x', command: 'exit', type: 'function_call', path: '/outside' }]] };
  assert.deepEqual(decodeChat(Buffer.from(JSON.stringify(untrusted)), 'x.json'),
    { title: '新会话', turns: [[{ role: 'user', text: 'x' }]] });
});

test('导出跨页按自然顺序去重，保留超长消息，排除命令和内部记录，遇到重复游标停止', async () => {
  const long = '中文'.repeat(35000);
  const early = { id: '1', items: [{ type: 'userMessage', content: [{ type: 'text', text: long }, { type: 'image', url: 'secret' }] },
    { type: 'reasoning', text: 'secret' }, { type: 'commandExecution', command: 'secret' }] };
  const recent = { id: '2', items: [{ type: 'agentMessage', text: '最后一条', phase: 'final_answer' }] };
  let repeat = false;
  const rpc: Rpc = {
    async request<T>(method: string, args: object) {
      assert.equal(method, 'thread/turns/list');
      const { threadId, itemsView, cursor } = args as Record<string, unknown>;
      assert.equal(threadId, 'chat');
      assert.equal(itemsView, 'full');
      return (cursor ? { data: [recent, early], nextCursor: repeat ? '2' : null } :
        { data: [recent], nextCursor: '2' }) as T;
    }, reply() {}, unsupported() {},
  };
  const out = await exportChat(rpc, 'chat', '多行\n标题');
  assert.deepEqual(out, { title: '多行 标题', turns: [[{ role: 'user', text: long + '\n[图片]' }],
    [{ role: 'assistant', text: '最后一条', phase: 'final_answer' }]] });
  repeat = true;
  await assert.rejects(exportChat(rpc, 'chat'), /分页重复/);
});

test('只从执行端的临时文本记录创建分支，成功和失败均清理临时文件', async t => {
  const home = mkdtempSync(join(tmpdir(), 'rc-import-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  let path = '';
  let fail = false;
  const rpc: Rpc = {
    codexHome: home,
    async request<T>(method: string, params: object) {
      assert.equal(method, 'thread/fork');
      const args = params as Record<string, string>;
      assert.equal(args.permissions, ':read-only');
      assert.equal(args.cwd, home);
      path = args.path;
      assert.equal(dirname(path), home);
      if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
      const lines = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.equal(lines[0].payload.id, args.threadId);
      assert.deepEqual(lines.filter(row => row.type === 'response_item').map(row => row.payload.content[0].text),
        chat.turns.flat().map(m => m.text));
      if (fail) throw new Error('执行端拒绝导入');
      return { thread: { id: 'copy', cwd: home } } as T;
    }, reply() {}, unsupported() {},
  };
  const options = startOptions(home, { access: 'readOnly' });
  await importChat(rpc, chat, options);
  assert.ok(!existsSync(path));
  fail = true;
  await assert.rejects(importChat(rpc, chat, options), /拒绝导入/);
  assert.ok(!existsSync(path));
});
