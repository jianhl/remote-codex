import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportArchive } from '../src/archiveExport';
import { storedImage, storedTurn } from '../src/archiveStore';
import { ArchiveTransfers, downloadArchive, uploadArchive } from '../src/archiveTransfer';
import { type Archive, digest, packArchive, unpackArchive } from '../src/chatArchive';
import { importChat } from '../src/chatTransfer';
import type { Client } from '../src/client';
import { archiveChunk, archiveLimit, validQuery, type Action, type Query } from '../src/protocol';
import type { Rpc } from '../src/rpc';
import { startOptions } from '../src/settings';

const png = readFileSync(join(__dirname, 'fixtures/示例.png'));
const url = 'data:image/png;base64,' + png.toString('base64');

test('完整聊天按轮次去重保留长命令、工具输出、图片位置和补丁，工程外引用单独确认', async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project');
  mkdirSync(cwd);
  writeFileSync(join(dir, 'outside.png'), png);
  writeFileSync(join(cwd, 'local.png'), png);
  const long = 'abc'.repeat(20000);
  const first = { id: 'first', status: 'failed', durationMs: 500, error: { message: '失败' }, items: [
    { id: 'u', type: 'userMessage', content: [{ type: 'text', text: '请检查' }, { type: 'image', url }] },
    { id: 'r', type: 'reasoning', text: '内部记录' },
    { id: 'c', type: 'commandExecution', status: 'failed', command: 'echo test', aggregatedOutput: long, exitCode: 1 },
    { id: 'a', type: 'agentMessage', text: '正在处理', phase: 'commentary' },
    { id: 'u2', type: 'userMessage', content: [{ type: 'text', text: '追加' }] },
    { id: 'm', type: 'mcpToolCall', server: 'server', tool: 'lookup', arguments: { id: 4 }, result: { content: [
      { type: 'image', mimeType: 'image/png', data: png.toString('base64') }, { type: 'text', text: '返回数据' }] } },
    { id: 'd', type: 'dynamicToolCall', contentItems: [{ type: 'inputImage', imageUrl: url }] },
    { id: 'g', type: 'imageGeneration', result: png.toString('base64'), status: 'completed' },
    { id: 'p', type: 'fileChange', changes: [{ path: '../readonly', diff: long, kind: { type: 'add' } }] },
    { id: 'b', type: 'agentMessage', text: '![内](local.png) [外](../outside.png) ![失效](gone.png)' },
  ] };
  const last = { id: 'last', status: 'inProgress', items: [
    { id: 't', type: 'functionCallOutput', output: [{ type: 'input_image', image_url: url }] }] };
  const rpc: Rpc = {
    async request<T>(method: string, params: object) {
      assert.equal(method, 'thread/turns/list');
      const { cursor, itemsView, deferImages } = params as Record<string, unknown>;
      assert.equal(itemsView, 'full');
      assert.equal(deferImages, false);
      return (cursor ? { data: [last, first] } : { data: [last], nextCursor: 'again' }) as T;
    }, reply() {}, unsupported() {},
  };
  const args = [rpc, { id: 'source', cwd }, '完整记录', [cwd]] as const;
  const initial = await exportArchive(...args);
  assert.deepEqual(initial.external, ['../outside.png']);
  assert.equal(initial.missing, 1);
  const { bytes, missing, external } = await exportArchive(...args, initial.external);
  assert.equal(missing, 1);
  assert.deepEqual(external, []);
  const { turns, images } = unpackArchive(bytes);
  assert.equal(images.size, 1);
  assert.deepEqual(images.get(digest(png)), png);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].durationMs, 500);
  assert.equal(turns[0].error, '失败');
  assert.equal(turns[1].status, 'unconfirmed');
  const rows = turns[0].entries;
  assert.deepEqual(rows.map(e => e.kind), ['user', 'command', 'assistant', 'user', 'tool', 'tool', 'tool', 'files', 'assistant']);
  assert.equal(rows[1].output, long);
  assert.equal(rows[1].exitCode, 1);
  assert.equal(rows[2].phase, 'commentary');
  assert.match(rows[4].output!, /返回数据/);
  assert.equal(rows[7].changes?.[0].diff, long);
  for (const row of [rows[0], rows[4], rows[5], rows[6], turns[1].entries[0]])
    assert.deepEqual(row.assets, [digest(png)]);
  assert.deepEqual(rows[8].markdownAssets, [digest(png), digest(png), null]);
  assert.doesNotMatch(JSON.stringify(turns), /内部记录|iVBORw0/);
});

test('导入验证格式、校验和、图片与引用，不还原路径、权限或可执行事件', async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sample: Archive = { title: '恢复', images: new Map([[digest(png), png]]),
    turns: [{ id: '../foreign', status: 'completed', entries: [
      { id: 'old', kind: 'user', text: '你好', pictures: [{ name: '示例', source: '../outside.png' }], assets: [digest(png)] },
      { id: 'danger', kind: 'command', text: 'never execute', output: 'private', status: 'completed' },
      { id: 'text', kind: 'assistant', text: '![图](secret.png)', markdownAssets: [null] },
    ] }] };
  const bytes = packArchive(sample);
  const copied = unpackArchive(bytes);
  assert.notEqual(copied.turns[0].id, '../foreign');
  assert.equal(copied.turns[0].entries[0].pictures?.[0].source, undefined);
  assert.throws(() => unpackArchive(bytes.subarray(0, -1)));
  bytes[50] ^= 1;
  assert.throws(() => unpackArchive(bytes));
  for (const invalid of [{ assets: ['../../secret'] }, { kind: 'system' }, { pictures: [] }, { text: 0 }]) {
    const bad = structuredClone(sample.turns);
    Object.assign(bad[0].entries[0], invalid);
    assert.throws(() => unpackArchive(packArchive({ ...sample, turns: bad })));
  }
  assert.throws(() => unpackArchive(packArchive({ ...sample, images: new Map([['bad', png]]) })));
  const rpc: Rpc = { codexHome: dir, async request<T>(method: string, params: object) {
    assert.equal(method, 'thread/fork');
    const p = params as Record<string, string>;
    assert.equal(p.cwd, dir);
    assert.equal(p.permissions, ':read-only');
    const history = readFileSync(p.path, 'utf8');
    assert.match(history, /你好/);
    assert.doesNotMatch(history, /never execute|outside.png|private|foreign|iVBOR/);
    return { thread: { id: 'copy', cwd: dir } } as T;
  }, reply() {}, unsupported() {} };
  await importChat(rpc, copied, startOptions(dir, { access: 'readOnly' }));
  const stored = await storedTurn(rpc, 'copy', copied.turns[0].id);
  assert.ok(stored);
  const query = { type: 'entryImage', threadId: 'copy', turnId: stored.id, entryId: stored.entries[0].id, index: 0 } as const;
  assert.equal((await storedImage(rpc, query, stored)).base64, png.toString('base64'));
  writeFileSync(join(dir, 'secret.png'), png);
  await assert.rejects(storedImage(rpc, { ...query, entryId: stored.entries[2].id,
    markdown: { source: 'secret.png', clicked: true } }, stored), /未包含/);
});

test('大于 4 MiB 的文件按连接分块往返，拒绝串线、乱序、超限和未完成的上传', async () => {
  const cache = new ArchiveTransfers();
  const socket = {};
  const bytes = Buffer.alloc(archiveChunk * 3 + 1, 123);
  const offer = cache.offer(socket, bytes);
  const request = { type: 'archiveChunk' as const, transfer: offer.transfer, offset: 0 };
  assert.throws(() => cache.chunk({}, request));
  assert.throws(() => cache.chunk(socket, { ...request, offset: 1 }));
  assert.ok(!validQuery({ ...request, data: 'AAAA', size: archiveLimit + 1 }));
  const client = { async send(q: Query | Action) {
    if (q.type === 'importArchive') {
      assert.deepEqual(cache.take(socket, q.transfer), bytes);
      assert.throws(() => cache.take(socket, q.transfer));
      return;
    }
    assert.ok(validQuery(q) && q.type === 'archiveChunk');
    const reply = cache.chunk(socket, q);
    if (q.data && !q.offset) assert.throws(() => cache.take(socket, q.transfer));
    return reply;
  } } as Client;
  const copy = await downloadArchive(client, { ...offer, type: 'exportArchive', threadId: 't', external: [], missing: 0 });
  assert.deepEqual(copy, bytes);
  await uploadArchive(client, copy);
});
