import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { changesOf, displayLines, editsIn, type Edit } from '../src/changes';
import { comparison, currentFile, workspaceFile, workspaceText } from '../src/comparison';
import { validQuery, type FileChange } from '../src/protocol';

function folder(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'remote-codex-diff-'));
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return cwd;
}
function edit(diff: string, path = 'price.ts', kind: FileChange['kind'] = { type: 'update' }): Edit {
  return { change: { path, diff, kind }, turnId: 't', entryId: 'i', index: 0, status: 'completed' };
}

test('导入的变更只使用历史补丁，忽略目标电脑的同名文件', async t => {
  const cwd = folder(t);
  const update = { ...edit('@@ -1 +1 @@\n-原文\n+新内容\n'), archived: true };
  const remove = { ...edit('删除前正文', 'price.ts', { type: 'delete' }), archived: true };
  let reads = 0;
  const read = async () => { reads++; return null; };
  deepEqual(await comparison([update], 0, cwd, read), { before: '原文\n', after: '新内容\n', note: '仅变更片段' });
  deepEqual(await comparison([remove], 0, cwd, read), { before: '删除前正文', after: '', note: '' });
  equal(reads, 0);
  throws(() => currentFile(cwd, [update], 0), /仅供阅览/);
});

test('连续修改同一行，按选择的操作独立还原并保留原文件的 CRLF', async t => {
  const cwd = folder(t);
  const file = join(cwd, 'price.ts');
  const current = '开头\r\n版本三\r\n末尾\r\n';
  writeFileSync(file, current);
  const edits = [edit('@@ -2 +2 @@\n-版本一\n+版本二\n'), edit('@@ -2 +2 @@\n-版本二\n+版本三\n', file)];
  const first = await comparison(edits, 0, cwd);
  const second = await comparison(edits, 1, cwd);
  equal(first.before, '开头\n版本一\n末尾\n');
  equal(first.after, '开头\n版本二\n末尾\n');
  equal(second.before, first.after);
  equal(second.after, '开头\n版本三\n末尾\n');
  equal(readFileSync(file, 'utf8'), current);
});

test('多区块包含纯插入、纯删除、无末尾换行，未完成时只预览拟议结果', async t => {
  const cwd = folder(t);
  const before = 'a\nb\nc\nd';
  const after = 'a\n新增\nb\nD\n';
  const delta = '@@ -1,0 +2 @@\n+新增\n@@ -3 +3,0 @@\n-c\n@@ -4 +4 @@\n-d\n\\ No newline at end of file\n+D\n';
  const file = join(cwd, 'price.ts');
  writeFileSync(file, after);
  equal((await comparison([edit(delta)], 0, cwd)).before, before);
  writeFileSync(file, before);
  const result = await comparison([{ ...edit(delta), status: 'declined' }], 0, cwd);
  equal(result.after, after);
  match(result.note, /拟议修改/);
  equal(readFileSync(file, 'utf8'), before);
});

test('后续改名、删除及同名重建后，旧文件保留空白对比，不能混入同名新文件', async t => {
  const cwd = folder(t);
  const newer = '完全不同的内容\n';
  const old = '保持\n两个\n';
  const edits = [edit('@@ -2 +2 @@\n-一个\n+两个\n'),
    edit('', 'price.ts', { type: 'update', move_path: 'new.ts' }),
    edit(old, 'new.ts', { type: 'delete' }), edit(newer, 'new.ts', { type: 'add' })];
  writeFileSync(join(cwd, 'new.ts'), newer);
  for (const i of [0, 1, 2]) {
    deepEqual(await comparison(edits, i, cwd), { before: '', after: '', note: '文件已删除' });
    equal(currentFile(cwd, edits, i), null);
  }
  equal(currentFile(cwd, edits, 3), join(cwd, 'new.ts'));
  deepEqual(await comparison(edits, 2), { before: '', after: '', note: '文件已删除' });
  deepEqual(await comparison([{ ...edits[2], status: 'declined' }], 0), { before: old, after: '', note: '拟议修改' });
  deepEqual(await comparison(edits, 3, cwd), { before: '', after: newer, note: '' });
  deepEqual(displayLines({ path: 'f', diff: '---\n+abc\n', kind: { type: 'add' } }).map(l => l.mark), ['+', '+']);
});

test('文件在工程中消失后仍能阅览空白对比，不能回填旧片段或创建文件', async t => {
  const cwd = folder(t);
  const delta = edit('@@ -1 +1 @@\n-原文\n+新内容\n');
  const missing = { before: '', after: '', note: '文件不存在' };
  for (const item of [delta, edit('', 'price.ts', { type: 'update', move_path: 'new.ts' }),
    edit('旧正文', 'price.ts', { type: 'add' }), { ...delta, change: { ...delta.change, truncated: true } }])
    deepEqual(await comparison([item], 0, cwd), missing);
  equal(await workspaceFile(cwd, 'price.ts'), null);
  equal(await workspaceText(cwd, 'price.ts'), null);
  // 真正存在的空文件仍可通过补丁复原删除最后一行前的状态。
  writeFileSync(join(cwd, 'price.ts'), '');
  equal((await comparison([edit('@@ -1 +0,0 @@\n-最后一行\n')], 0, cwd)).before, '最后一行\n');
  equal(await workspaceText(cwd, 'price.ts/child'), null);
  const proposal = { ...edit('拟议正文', 'pending.ts', { type: 'add' }), status: 'inProgress' };
  deepEqual(await comparison([proposal], 0, cwd), { before: '', after: '拟议正文', note: '拟议修改' });
});

test('打开工程文件使用当前路径，跟随后续改名，尚未生效的移动保留旧路径', async t => {
  const cwd = folder(t);
  const edits = [edit('原文', 'price.ts', { type: 'add' }),
    edit('', 'price.ts', { type: 'update', move_path: '新 文件.ts' }),
    { ...edit('', '新 文件.ts', { type: 'update', move_path: 'other.ts' }), status: 'declined' }];
  const file = join(cwd, '新 文件.ts');
  writeFileSync(file, '当前正文\n');
  for (const i of [0, 1, 2]) {
    const name = currentFile(cwd, edits, i);
    ok(name);
    equal(await workspaceFile(cwd, name), file);
    equal(await workspaceText(cwd, name), '当前正文\n');
  }
  throws(() => currentFile(cwd, [{ ...edits[0], status: 'inProgress' }], 0), /尚未写入/);
});

test('本地映射从执行端还原完整上下文，读取失败退回变更片段', async () => {
  const edits = [edit('@@ -2 +2 @@\n-原文\n+修改\n'),
    edit('', 'price.ts', { type: 'update', move_path: '/demo/新 文件.ts' })];
  const read = async (file: string) => {
    equal(file, '/demo/新 文件.ts');
    return '开头\n修改\n末尾\n';
  };
  equal(currentFile('/demo', edits, 0, true), '/demo/新 文件.ts');
  const pair = await comparison(edits, 0, '/demo', read);
  equal(pair.before, '开头\n原文\n末尾\n');
  equal(pair.after, '开头\n修改\n末尾\n');
  deepEqual(await comparison(edits, 0, '/demo', async () => null), { before: '', after: '', note: '文件不存在' });
  equal((await comparison(edits, 0, '/demo', async () => undefined)).note, '仅变更片段');
  equal((await comparison(edits, 0, undefined, read)).note, '仅变更片段');
  equal(validQuery({ type: 'changeText', path: 'src/新 文件.ts' }), true);
  for (const path of ['../file', '/path', 'dir/../../file', 'x:y', '', 'a\nb', 'C:\\temp', null])
    equal(validQuery({ type: 'changeText', path }), false);
});

test('上下文不匹配、跨工程、路径越界、软链接、二进制和大文件一律只展示变更片段', async t => {
  const cwd = folder(t);
  const text = '私有行\nnew\n';
  writeFileSync(join(cwd, '../outside'), text);
  symlinkSync('../outside', join(cwd, 'link'));
  writeFileSync(join(cwd, 'changed'), '私有行\nthird\n');
  writeFileSync(join(cwd, 'binary'), 'a\0b\nnew\n');
  writeFileSync(join(cwd, 'large'), text + 'p'.repeat(2 * 1024 * 1024));
  for (const name of ['../outside', 'link', '.', 'x\ny']) await rejects(workspaceFile(cwd, name));
  equal(await workspaceFile(cwd, 'large'), join(cwd, 'large'));
  for (const name of ['../outside', 'link', 'changed', 'binary', 'large']) {
    const entry = edit('@@ -2 +2 @@\n-old\n+new\n', name);
    for (const root of [cwd, undefined]) {
      deepEqual(await comparison([entry], 0, root), { before: 'old\n', after: 'new\n', note: '仅变更片段' });
    }
  }
});

test('旧版多文件记录可拆分为独立变更，不猜测不完整补丁、无方向正文或截断内容', async () => {
  const diff = '@@ -1 +1 @@\n-old\n+new\n';
  const legacy = { kind: 'files' as const, id: 'op', text: 'a\nb', output: 'a\n' + diff + '\nb\n原文' };
  const edits = editsIn({ id: 'turn', status: 'completed', entries: [legacy] });
  equal(edits[0].change.diff, diff);
  equal(edits[1].index, 1);
  equal((await comparison(edits, 0)).after, 'new\n');
  await rejects(comparison(edits, 1), /没有可核对/);
  await rejects(comparison([edit('@@ -1,3 +1 @@\n-a\n+b\n')], 0), /没有可核对/);
  const [bad] = changesOf({ ...legacy, output: '…（前文已折叠）\n' + diff });
  await rejects(comparison([{ ...edits[0], change: bad }], 0), /截断/);
});
