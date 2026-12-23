import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Uri, WorkspaceFolder } from 'vscode';
import { localFile } from '../src/ideContext';
import { projectPaths } from '../src/paths';
import type { Rpc } from '../src/rpc';
import { Session } from '../src/session';
import { windowProject, workspaceId } from '../src/workspace';

function uri(fsPath: string, scheme = 'file') {
  return { fsPath, scheme, toString: () => scheme + ':' + fsPath } as Uri;
}

test('按 VS Code 窗口的打开方式识别工作区、文件夹、单文件和空窗口', () => {
  const root = join(tmpdir(), 'folder');
  const secondary = join(tmpdir(), 'secondary');
  const folders: WorkspaceFolder[] = [
    { uri: uri(root), name: '一个目录', index: 0 },
    { uri: uri(secondary, 'vscode-remote'), name: '另一个目录', index: 1 },
  ];
  const file = uri(join(secondary, 'opened.ts'));
  const config = uri(join(tmpdir(), 'my.code-workspace'));
  assert.deepEqual(windowProject(folders.slice(0, 1), undefined, undefined, file), { folder: root });
  assert.deepEqual(windowProject(undefined, undefined, undefined, file), { folder: secondary });
  assert.equal(windowProject(undefined, undefined, undefined, uri('Untitled-1', 'untitled')), undefined);
  assert.equal(windowProject([], config, '演示', file), undefined);
  assert.equal(windowProject(folders, config, '演示', file)?.folder, root);
  assert.deepEqual(windowProject(folders, config, '演示', file)?.workspace?.roots, [root, secondary]);
  assert.equal(windowProject(folders.slice(0, 1), config, '演示', file)?.workspace?.id, workspaceId(config.fsPath));
  assert.equal(windowProject(folders, uri('12345', 'untitled'), undefined, file)?.workspace?.file, undefined);
});

test('常驻会话按工作区区分，工作区的所有根目录参与文件读取与 Codex 执行', async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'rc-workspace-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const a = join(home, 'backend'), b = join(home, 'frontend');
  mkdirSync(a);
  mkdirSync(b);
  const entry = join(b, 'main.ts');
  writeFileSync(entry, 'export {};\n');
  const file = join(home, 'demo.code-workspace');
  const scope = { id: workspaceId(file), name: '演示', file, roots: [a, b] };
  const reordered = { ...scope, roots: [b, a] };
  const workspace = projectPaths(a, home, true, scope);
  const direct = projectPaths(a, home);
  assert.notEqual(workspace.socket, direct.socket);
  assert.equal(workspace.socket, projectPaths(b, home, false, reordered).socket);
  assert.equal(workspace.index, projectPaths(b, home, false, reordered).index);
  assert.notEqual(workspace.index, projectPaths(a, home, false,
    { ...scope, id: workspaceId(file + '.other') }).index);
  assert.equal(localFile(a, [{ local: a, execution: a }, { local: b, execution: b }], uri(entry)),
    entry.replace(/\\/g, '/'));

  const turn = { id: 'turn', status: 'completed', items: [] };
  const stored = [{ id: 'folder-thread', cwd: a, preview: '目录', source: 'cli', recencyAt: 1, status: { type: 'idle' } }];
  const calls: [string, Record<string, unknown>][] = [];
  const rpc: Rpc = {
    async request<T>(method: string, params: object) {
      const args = params as Record<string, unknown>;
      calls.push([method, args]);
      if (method === 'thread/start') {
        const thread = { ...stored[0], preview: '工作区', id: 'thread-' + stored.length, cwd: args.cwd as string };
        stored.push(thread);
        return { thread, model: 'test' } as T;
      }
      if (method === 'turn/start') return { turn } as T;
      if (method === 'thread/list') return { data: stored, nextCursor: null } as T;
      if (method === 'thread/read' || method === 'thread/resume')
        return { thread: stored.find(thread => thread.id === args.threadId), model: 'test' } as T;
      if (method === 'thread/goal/get' || method === 'thread/turns/list' || method === 'project/list')
        return { data: [] } as T;
      throw new Error('意外请求 ' + method);
    },
    reply() {},
    unsupported() {},
  };
  const scoped = new Session(rpc, workspace.cwd, workspace.index, undefined, undefined, scope, workspace.workspaceIndexes);
  const directory = new Session(rpc, direct.cwd, direct.index, undefined, undefined, undefined, direct.workspaceIndexes);
  await scoped.restore();
  await directory.restore();
  const first = {}, second = {};
  scoped.attach(first);
  scoped.attach(second);
  scoped.updateWorkspace(scope, first);
  scoped.updateWorkspace(reordered, second);
  assert.equal(scoped.snapshot(first).cwd, a);
  assert.equal(scoped.snapshot(second).cwd, b);
  const files = await scoped.query({ type: 'files', directory: '', root: b }, first);
  assert.deepEqual(files, { type: 'files', more: false, items: [{ root: b, type: 'file', path: 'main.ts' }] });
  await assert.rejects(scoped.query({ type: 'changeText', root: home, path: 'secret.txt' }, first), /当前工程/);
  await scoped.act({ type: 'send', threadId: null, text: '检查前端', attachments: [{ type: 'file', root: b, path: 'main.ts' }] }, first);
  assert.equal(scoped.snapshot(first).cwd, a);
  assert.deepEqual(calls.find(([method]) => method === 'thread/start')?.[1].runtimeWorkspaceRoots, [a, b]);
  assert.deepEqual(calls.find(([method]) => method === 'turn/start')?.[1].runtimeWorkspaceRoots, [a, b]);
  await scoped.act({ type: 'switch', threadId: null }, second);
  await scoped.act({ type: 'send', threadId: null, text: '在第二个窗口继续' }, second);
  assert.equal(scoped.snapshot(second).cwd, b);

  const page = await scoped.query({ type: 'browse', cursor: null }, first);
  assert.ok(page.type === 'page' && page.project === scope.id);
  assert.deepEqual(new Set(page.rows.map(row => row.id)), new Set(['thread-1', 'thread-2']));
  const folderPage = await directory.query({ type: 'browse', cursor: null });
  assert.ok(folderPage.type === 'page');
  assert.deepEqual(folderPage.rows.map(row => row.id), ['folder-thread']);
  const all = await directory.query({ type: 'browse', all: true, cursor: null });
  assert.ok(all.type === 'page' && all.all);
  assert.equal(all.rows.length, 3);
  assert.equal(all.rows.find(row => row.id === 'folder-thread')?.project, a);
  for (const id of ['thread-1', 'thread-2']) {
    assert.equal(all.rows.find(row => row.id === id)?.project, scope.id);
    assert.equal(all.rows.find(row => row.id === id)?.projectName, scope.name);
  }
  const location = await directory.query({ type: 'locate', threadId: 'thread-2' });
  assert.ok(location.type === 'locate' && location.workspace?.id === scope.id && location.cwd === b);
  const projects = await directory.query({ type: 'projects', cursor: null });
  assert.ok(projects.type === 'projects');
  assert.equal(projects.projects.find(project => project.id === scope.id)?.count, 2);
  await directory.query({ type: 'browse', project: scope.id, cursor: null });
  const preview = await directory.query({ type: 'preview', project: scope.id, threadId: 'thread-2' });
  assert.ok(preview.type === 'preview' && preview.cwd === b && preview.workspace?.file === file);
  await assert.rejects(directory.act({ type: 'switch', threadId: 'thread-2' }), /不属于本项目/);
  const reopened = new Session(rpc, b, workspace.index, undefined, undefined, reordered, workspace.workspaceIndexes);
  await reopened.restore();
  assert.equal(reopened.state.threadId, 'thread-2');
});

test('历史按工作区绑定隔离，当前目录和全部工程均不能发现或接管标准会话', async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'rc-official-workspace-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const a = join(home, 'api'), b = join(home, 'web');
  mkdirSync(a);
  mkdirSync(b);
  const scope = { id: workspaceId(join(home, 'multi.code-workspace')), name: '前后端', roots: [a, b] };
  const foreign = { ...scope, id: workspaceId(join(home, 'other.code-workspace')), name: '单独绑定' };
  const paths = projectPaths(a, home, true, scope);
  const external = projectPaths(b, home, true, foreign);
  writeFileSync(external.index, JSON.stringify({ workspace: foreign, history: [{ id: 'bound', updated: 0 }] }));
  const row = (id: string, cwd: string, recencyAt: number) => ({ id, cwd, recencyAt, source: 'appServer',
    model: 'gpt', preview: id, status: { type: 'notLoaded' } });
  const threads = [row('bound', b, 6), row('sibling', b + '-old', 5), row('child', join(a, 'test'), 4),
    row('second', b, 3), row('first', a, 2), row('own', a, 1),
    { ...row('standard', b, 99), source: 'vscode' }];
  const calls: string[] = [];
  let latest = 'old';
  const rpc: Rpc = {
    async request<T>(method: string, params: object) {
      const args = params as { threadId: string; includedThreadIds?: string[]; cursor?: string };
      calls.push(method);
      if (method === 'thread/list') {
        if (args.includedThreadIds)
          return { data: threads.filter(t => args.includedThreadIds!.includes(t.id)), nextCursor: null } as T;
        return (args.cursor ? { data: threads.slice(3), nextCursor: null }
          : { data: threads.slice(0, 3), nextCursor: 'page2' }) as T;
      }
      if (method === 'thread/read' || method === 'thread/resume')
        return { thread: threads.find(t => t.id === args.threadId), model: 'gpt' } as T;
      if (method === 'thread/turns/list') return { data: [{ id: latest, status: 'completed', items: [] }] } as T;
      if (method === 'thread/goal/get') return { goal: null } as T;
      if (method === 'turn/start') {
        assert.equal(args.threadId, 'second');
        return { turn: { id: 'follow-up', status: 'completed', items: [] } } as T;
      }
      throw new Error(method);
    },
    reply() {}, unsupported() {},
  };
  const connect = async () => {
    const s = new Session(rpc, a, paths.index, undefined, undefined, scope, paths.workspaceIndexes);
    await s.restore();
    return s;
  };
  const unbound = await connect();
  const found = await unbound.query({ type: 'browse', cursor: null, find: 'second' });
  assert.ok(found.type === 'page' && !found.rows.length);
  writeFileSync(paths.index, JSON.stringify({ workspace: scope, history: ['own', 'first', 'second', 'standard'].map(id => ({ id, updated: 0 })) }));
  const session = await connect();
  const page = await session.query({ type: 'browse', cursor: null });
  assert.ok(page.type === 'page');
  assert.deepEqual(page.rows.map(t => t.id), ['second', 'first', 'own']);
  const preview = await session.query({ type: 'preview', threadId: 'second' });
  assert.ok(preview.type === 'preview' && preview.cwd === b && preview.workspace?.id === scope.id);
  const global = await session.query({ type: 'browse', cursor: null, all: true });
  assert.ok(global.type === 'page' && global.rows[0].project === foreign.id);
  const more = await session.query({ type: 'browse', cursor: 'page2', all: true });
  assert.ok(more.type === 'page' && more.rows[0].project === scope.id);
  assert.ok(!more.rows.some(row => row.id === 'standard'));
  await assert.rejects(session.act({ type: 'switch', threadId: 'standard' }), /不一致/);
  await assert.rejects(session.query({ type: 'preview', threadId: 'standard' }), /不一致/);
  await assert.rejects(session.act({ type: 'switch', threadId: 'bound' }), /不属于/);
  await assert.rejects(session.act({ type: 'switch', threadId: 'sibling' }), /不属于/);
  const locate = await session.query({ type: 'locate', threadId: 'second' });
  assert.ok(locate.type === 'locate' && locate.cwd === b && locate.workspace?.id === scope.id);
  await session.act({ type: 'switch', threadId: 'second' });
  assert.equal(session.state.cwd, b);
  const restored = await connect();
  assert.equal(restored.state.threadId, 'second');
  latest = 'new';
  await restored.act({ type: 'refreshHistory', threadId: 'first' });
  assert.equal(restored.state.tasks[0].id, 'old');
  await restored.act({ type: 'refreshHistory', threadId: 'second' });
  assert.equal(restored.state.tasks[0].id, 'new');
  assert.ok(!calls.includes('thread/resume'));
  const send = { type: 'send', threadId: 'second', text: '继续' } as const;
  threads[3].cwd = b + '-old';
  await assert.rejects(restored.act(send), /目录/);
  assert.ok(!calls.includes('thread/resume'));
  threads[3].cwd = b;
  latest = 'changed-again';
  await assert.rejects(restored.act(send), /另一端已更新/);
  assert.ok(!calls.includes('turn/start'));
  await restored.act(send);
  assert.equal(calls.filter(m => m === 'turn/start').length, 1);
  assert.equal(restored.state.history[0].id, 'second');
  const direct = projectPaths(b, home);
  const folder = new Session(rpc, b, direct.index, undefined, undefined, undefined, direct.workspaceIndexes);
  await folder.restore();
  const visible = await folder.query({ type: 'browse', cursor: null, find: 'second' });
  assert.ok(visible.type === 'page' && !visible.rows.length);
  const excluded = await folder.query({ type: 'browse', cursor: null, find: 'standard' });
  assert.ok(excluded.type === 'page' && !excluded.rows.length);
});
