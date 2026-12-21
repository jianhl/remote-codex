import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readProjectImage } from '../src/images';
import { createMarkdown } from '../src/markdown';
import { pictureSource } from '../src/pictureSource';
import { validQuery, type State } from '../src/protocol';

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
  assert.equal(doc.pictures.length, 1);
  await assert.rejects(readProjectImage(__dirname, doc.pictures[0].source), /当前工程/);
  assert.match(parse('[正常网页](https://example.org)').html, /href="https:\/\/example.org/);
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
