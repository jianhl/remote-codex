import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inlineImage, readProjectImage } from '../src/images';
import { pictureReferences, readEntryImage } from '../src/itemImages';
import { createMarkdown } from '../src/markdown';
import { itemPictureQuery, pictureSource } from '../src/pictureSource';
import { validQuery, type State } from '../src/protocol';
import type { Rpc, WireItem } from '../src/rpc';

const parse = createMarkdown();
const path = join(__dirname, 'fixtures/示例.png');
const source = readFileSync(path);
const markdown = '| WSL | SSH |\n|---|---|\n| ![本地WSL](<' + path + '>) | ![远程SSH](<test/fixtures/示例.png>) |';

test('表格中的中文路径和尖括号解析为占位符，不让页面直接请求图片', async () => {
  const result = parse(markdown);
  assert.match(result.html, /<table>/);
  assert.doesNotMatch(result.html, /<img|src=|示例|fixtures/);
  assert.deepEqual(result.pictures.map(p => p.alt), ['本地WSL', '远程SSH']);
  assert.equal(decodeURIComponent(result.pictures[0].source), path);
  const img = await readProjectImage(join(__dirname, '..'), result.pictures[0].source);
  assert.equal(img.mime, 'image/png');
  assert.deepEqual(Buffer.from(img.base64, 'base64'), source);
});

test('禁止 HTML 注入、危险链接、代码块加载和外部图片下载', async () => {
  const doc = parse('<script>alert(1)</script>\n\n<img src=x onerror=x>\n\n[文本](command:run)\n\n' +
    '~~~md\n![代码](x.png)\n~~~\n\n![跟踪](https://example.org/test.png)\n\n[文件](file:///tmp/a.png)');
  assert.doesNotMatch(doc.html, /<script|<img|href="(?:command|file):|https:\/\/example/);
  assert.equal(doc.pictures.length, 2);
  assert.equal(doc.pictures[1].source, 'file:///tmp/a.png');
  await assert.rejects(readProjectImage(__dirname, doc.pictures[0].source), /当前工程/);
  assert.match(parse('[正常网页](https://example.org)').html, /href="https:\/\/example.org/);
});

test('本地图片文字链接和内嵌图片统一编号，保留链接文字，外部网页仍按普通链接处理', async () => {
  const text = '[查看**折叠**效果](<test/fixtures/示例.png>) · ![缩略图](test/fixtures/示例.png) · ' +
    '[查看展开效果](<./截图/带 空格.JPG?x=1#p>) [网页](https://example.org/test.png) ' +
    '[文档](README.md) [外部](//example.org/test.png) [图片](command:open.png) ' +
    '[![内部图片](test/fixtures/示例.png)](full.png)';
  const result = parse(text);
  assert.deepEqual(result.pictures.map(item => item.alt), ['查看折叠效果', '缩略图', '查看展开效果', '内部图片']);
  assert.match(result.html, /data-index="0">查看<strong>折叠<\/strong>效果<\/button>/);
  assert.match(result.html, /data-index="2">查看展开效果<\/button>/);
  assert.match(result.html, /href="https:\/\/example.org\/test.png"/);
  assert.doesNotMatch(result.html, /fixtures|href="(?:command|\/\/)|href="README/);
  const state = { cwd: join(__dirname, '..'), threadId: 'thread', tasks: [{ id: 'turn', status: 'completed',
    entries: [{ id: 'reply', kind: 'assistant', text }] }] } as State;
  const request = { threadId: 'thread', turnId: 'turn', entryId: 'reply', index: 0, source: '/fake.png' };
  const src = pictureSource(state, state, { ...request, preview: true });
  assert.equal((await readProjectImage(state.cwd, src)).base64, source.toString('base64'));
  assert.equal(decodeURIComponent(pictureSource(state, undefined, { ...request, index: 2 })), './截图/带 空格.JPG?x=1#p');
});

test('网页只能取真实回复中的图片，拒绝手填路径、其他会话和异工程预览', () => {
  const request = { threadId: 't', turnId: 'v', entryId: 'reply', index: 1, source: '/tmp/other.png' };
  const state: State = { cwd: '/project', ready: true, pid: 3, model: 'test', threadId: 't', turnId: null,
    approvals: [], history: [], notice: '', tasks: [{ id: 'v', status: 'completed', entries: [
      { id: 'reply', kind: 'assistant', text: markdown }, { id: 'user', kind: 'user', text: markdown },
    ] }] };
  assert.equal(decodeURIComponent(pictureSource(state, undefined, request)), 'test/fixtures/示例.png');
  for (const invalid of [{ threadId: 'z' }, { turnId: 'z' }, { entryId: 'user' }, { index: -1 },
    { index: '1' }, { index: 2 }, { preview: true }])
    assert.throws(() => pictureSource(state, undefined, { ...request, ...invalid }));
  assert.throws(() => pictureSource(state, { ...state, cwd: '/project2' }, { ...request, preview: true }), /所属工程/);
  assert.equal(pictureSource(state, state, { ...request, preview: true }), pictureSource(state, undefined, request));
  for (const value of ['', null, {}, 'x'.repeat(8193)]) assert.equal(validQuery({ type: 'image', source: value }), false);
});

test('执行端检查路径、软链接、文件签名、文件类型和大小，兼容空格及 file URI', async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'remote-image-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, '项目');
  mkdirSync(root);
  const inside = join(root, '样例 1.png');
  const outside = join(dir, '其他.png');
  writeFileSync(inside, source);
  writeFileSync(outside, source);
  symlinkSync(outside, join(root, '链接.png'));
  writeFileSync(join(root, '伪装.png'), 'private');
  writeFileSync(join(root, '图片.svg'), '<svg/>');
  writeFileSync(join(root, '超限.png'), source);
  truncateSync(join(root, '超限.png'), 8 * 1024 * 1024 + 1);
  mkdirSync(join(root, 'dir.png'));
  for (const name of [pathToFileURL(inside).href, '样例%201.png?v=2', './样例 1.png', inside]) {
    const img = await readProjectImage(root, name);
    assert.equal(img.base64, source.toString('base64'));
  }
  for (const name of [outside, '../其他.png', '..%2F其他.png', '链接.png', '伪装.png', '图片.svg', '超限.png',
    'file://host/图片.png', 'dir.png', '//example/image.png', '%2F%2Fexample/image.png', '%00.png'])
    await assert.rejects(readProjectImage(root, name), name);
});

test('分析工具记录和用户图片使用会话内引用，不广播图片数据', async () => {
  const base64 = source.toString('base64');
  const view: WireItem = { type: 'imageView', id: 'view', path: '/project/图 #%.png' };
  const mcp: WireItem = { type: 'mcpToolCall', id: 'mcp',
    result: { content: [{ type: 'image', mimeType: 'image/png', data: base64 }] } };
  const pictures = pictureReferences(view);
  assert.equal(decodeURIComponent(pictures![0].source!), view.path);
  assert.deepEqual(pictureReferences(mcp), [{ name: '工具图片' }]);
  assert.deepEqual(pictureReferences({ type: 'userMessage', id: 'u',
    content: [{ type: 'image', url: 'https://example.org/private.png' }] }), undefined);
  const state: State = { cwd: '/project', ready: true, pid: 3, model: 'test', threadId: 't', turnId: null,
    approvals: [], history: [], notice: '', tasks: [{ id: 'v', status: 'completed', entries: [
      { id: 'view', kind: 'tool', text: '查看图片', pictures },
      { id: 'mcp', kind: 'tool', text: '截图工具', pictures: pictureReferences(mcp) },
    ] }] };
  const params = { threadId: 't', turnId: 'v', entryId: 'mcp', index: 0 };
  const query = itemPictureQuery(state, state, { ...params, preview: true, source: '/tmp/other.png' });
  assert.deepEqual(query, { type: 'entryImage', ...params });
  assert.ok(validQuery(query));
  assert.notEqual(query.type, 'image');
  if (query.type !== 'entryImage') assert.fail('应按条目读取图片');
  const file = itemPictureQuery(state, undefined, { ...params, entryId: 'view', path: '/tmp/private.png' });
  assert.equal(file.type === 'image' && decodeURIComponent(file.source), view.path);
  assert.throws(() => itemPictureQuery(state, { ...state, cwd: '/foreign' }, { ...params, preview: true }), /所属工程/);
  assert.throws(() => itemPictureQuery(state, undefined, { ...params, index: 5 }), /图片引用/);
  const rpc: Rpc = {
    async request<T>(method: string, params: object) {
      assert.equal(method, 'thread/items/read');
      assert.deepEqual(params, { threadId: 't', turnId: 'v', itemIds: ['mcp'], deferImages: false });
      return { data: [{ turnId: 'v', item: mcp }] } as T;
    },
    reply() {}, unsupported() {},
  };
  assert.deepEqual(await readEntryImage(rpc, query, state.cwd, [state.cwd]), { type: 'image', mime: 'image/png', base64 });
  assert.throws(() => inlineImage(base64, 'image/jpeg'), /图片类型/);
  assert.throws(() => inlineImage('data:image/svg+xml;base64,PHN2Zz4='), /图片编码/);
  assert.throws(() => inlineImage('x'.repeat(12_000_000)), /8 MiB/);
});
