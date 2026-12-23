import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { wslTransport, sshTransport } from './transport';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { projectPaths } from '../src/paths';
import { stageStart } from '../src/recovery';
import { pictureSource } from '../src/pictureSource';
import type { Action, Answer, Query, State } from '../src/protocol';
import { createFixture, until } from './fixture';

const execute = promisify(execFile);
const mode = process.argv[2];

async function main() {
  assert.ok(['wsl', 'ssh'].includes(mode));
  const f = await createFixture();
  const paths = projectPaths(f.cwd);
  let child: number | undefined;
  let transport: ReturnType<typeof wslTransport> | undefined;
  try {
    const ssh = mode === 'ssh' ? await sshTransport(f.dir) : undefined;
    transport = ssh ?? wslTransport();
    async function visit(action: Action | Query | null = null) {
      const encoded = Buffer.from(JSON.stringify(action)).toString('base64');
      const result = await transport!.run(['/usr/bin/env', 'REMOTE_CODEX_HOME=' + process.env.REMOTE_CODEX_HOME,
        process.execPath, '--import', require.resolve('tsx'),
        join(__dirname, 'host.ts'), f.cwd, f.executable, encoded]);
      const reply: { hostPid: number; state: State; answer?: Answer } = JSON.parse(result.stdout.trim());
      child = reply.state.pid;
      return reply;
    }
    async function waitState(test: (s: State) => boolean): Promise<State> {
      const deadline = Date.now() + 20000;
      let state: State;
      do {
        state = (await visit()).state;
        if (test(state)) return state;
        await sleep(100);
      } while (Date.now() < deadline);
      throw new Error('状态未达到预期 ' + JSON.stringify(state));
    }
    // 列表与提交跨两个短命宿主。核对实际到达 Responses 的参数，防止前端只改变了按钮文案。
    const choices = (await visit({ type: 'models' })).answer;
    assert.ok(choices?.type === 'models' && choices.defaults?.model === 'gpt-5.4');
    const model = choices.models.find(m => m.efforts.includes('max') && m.tiers?.some(t => t.id === 'priority'));
    assert.ok(model, '测试 CLI 未列出 Max 和快速模式');
    const first = await visit({ type: 'send', threadId: null, text: '在关窗期间继续第一轮任务',
      model: model.id, effort: 'max', serviceTier: 'priority' });
    const { threadId, pid, codexPid } = first.state;
    assert.ok(threadId && first.state.turnId && codexPid);
    await f.waitRequest();
    assert.deepEqual(f.lastModel, { model: model.id, effort: 'max', tier: 'priority' });
    assert.deepEqual([first.state.model, first.state.effort, first.state.serviceTier], [model.id, 'max', 'priority']);
    console.log(mode + ' 模型目录、工程默认配置、实际请求 ' + model.id + ' / Max / priority 通过');
    // 测试提供商没有 ChatGPT 登录。读取用量必须返回明确的不可用状态，且不能发送新提示词。
    const usage = await visit({ type: 'usage' });
    assert.ok(usage.answer?.type === 'usage');
    assert.ok(['provider', 'signedOut'].includes(usage.answer.status), usage.answer.status);
    assert.equal(usage.state.turnId, first.state.turnId);
    assert.equal(usage.state.pid, pid);
    assert.equal(f.count, 1);
    console.log(mode + ' 在任务运行中查询账号用量通过，当前提供商未登录 ChatGPT，原任务保持运行');
    // 此处第一个宿主已经完全退出，真实模型流保持挂起，等释放后才可能完成。
    process.kill(pid, 0);
    process.kill(codexPid, 0);
    const source = readFileSync(join(__dirname, 'fixtures/示例.png'));
    mkdirSync(join(f.cwd, '截图'));
    const path = join(f.cwd, '截图', '中文 路径.png');
    writeFileSync(path, source);
    const expected = f.release(false, undefined, '| 本地 WSL | SSH |\n|---|---|\n| ![图](<' + path + '>) | ![图](<截图/中文 路径.png>) |');
    const second = await visit();
    assert.notEqual(first.hostPid, second.hostPid);
    const finished = await waitState(s => s.tasks[0]?.status === 'completed');
    assert.deepEqual([finished.pid, finished.codexPid, finished.threadId], [pid, codexPid, threadId]);
    assert.equal(finished.tasks[0].entries.at(-1)?.text, expected);
    for (const index of [0, 1]) {
      const query = pictureSource(finished, undefined, { index, threadId, turnId: finished.tasks[0].id,
        entryId: finished.tasks[0].entries.at(-1)!.id });
      const img = (await visit({ type: 'image', source: query })).answer;
      assert.ok(img?.type === 'image' && img.mime === 'image/png');
      assert.deepEqual(Buffer.from(img.base64, 'base64'), source);
    }
    assert.ok(!JSON.stringify(finished).includes(source.toString('base64').slice(0, 60)));
    console.log(mode + ' Markdown 表格绝对路径与相对路径、中文空格图片逐字节一致，快照无图片数据');
    assert.equal(f.count, 1);
    console.log(`${mode} 宿主 ${first.hostPid} → ${second.hostPid}，服务 ${pid}，Codex ${codexPid}，离线完成且未重发`);

    // 短命宿主断开后，人工模式保留待处理的请求，另一个宿主只能用原有令牌回复。
    const marker = join(f.cwd, 'approved.txt');
    for (const question of [false, true]) {
      f.setNext('wait');
      await visit({ type: 'send', threadId, text: '测试离线默认处理', access: 'ask', serviceTier: null });
      await f.waitRequest();
      assert.notEqual(f.lastModel.tier, 'priority');
      if (question) f.ask();
      else f.release(true);
      const pending = (await waitState(s => !!s.approvals.length)).approvals[0];
      assert.equal((await visit()).state.approvals[0].token, pending.token);
      if (!question) assert.equal(existsSync(marker), false);
      await visit(question ? { type: 'answer', token: pending.token, answers: ['详细'] }
        : { type: 'decide', token: pending.token, decision: 'accept' });
      const done = await waitState(s => !s.turnId);
      assert.equal(done.approvals.length, 0);
      assert.equal(done.autoResult, undefined);
      if (!question) assert.equal(readFileSync(marker, 'utf8'), 'remote-codex-approved');
    }
    console.log(mode + ' 离线审批和提问等待人工接手，实际文件内容正确');

    f.setNext('wait');
    const running = await visit({ type: 'send', threadId, text: '等待中断' });
    await f.waitRequest();
    await visit({ type: 'interrupt', turnId: running.state.turnId! });
    const interrupted = await waitState(s => !s.turnId);
    assert.equal(interrupted.tasks.at(-1)?.status, 'interrupted');
    await visit({ type: 'stop' });
    await until(() => !existsSync(paths.socket), '停止服务');
    // 锁会在旧进程真正退出时释放。连接操作不能误连到尚未退出的旧进程。
    await until(() => !existsSync('/proc/' + pid), '释放启动锁');
    const start = stageStart({ kind: 'native', folder: f.cwd, local: f.cwd, settings: { executable: f.executable } },
      join(__dirname, '../dist'));
    try {
      const { stdout } = await transport.run([process.execPath, start.helper, start.id]);
      await start.wait(AbortSignal.timeout(1000));
      assert.match(stdout, /服务已就绪/);
      assert.equal(f.count, 6);
      console.log(mode + ' 工作区终端在原执行端启动，未重发消息');
    } finally { start.dispose(); }
    const restored = (await visit()).state;
    assert.notEqual(restored.pid, pid);
    assert.equal(restored.threadId, threadId);
    assert.equal(restored.tasks[0]?.entries.at(-1)?.text, expected);
    assert.equal(restored.tasks.length, 4);
    assert.equal(f.count, 6);
    console.log(`${mode} 中断及冷启动恢复通过，线程 ${threadId}，共 ${restored.tasks.length} 轮`);

    // 另起两个独立 CLI，绕开扩展索引。一个在当前目录，另一个在同名前缀的兄弟目录。
    const other = f.cwd + '-other';
    mkdirSync(other);
    const cli = (path: string, text: string) => {
      const result = execute(f.executable,
        ['exec', '--skip-git-repo-check', '-C', path, text], { timeout: 30000 });
      // 非交互 CLI 还会读取 stdin 作为补充提示词。发送 EOF 后它才会开始请求模型。
      result.child.stdin?.end();
      return result;
    };
    await sleep(1100);
    const title = '工程内已有的 CLI 会话';
    await cli(f.cwd, title);
    await cli(other, '其他工程的私有会话');
    const page = (await visit({ type: 'browse', cursor: null })).answer;
    assert.ok(page?.type === 'page');
    assert.equal(page.rows.length, 2);
    assert.ok(page.rows.some(row => row.id === threadId));
    const all = (await visit({ type: 'browse', cursor: null, all: true })).answer;
    assert.ok(all?.type === 'page' && all.all && all.rows.length === 3);
    const externalRow = all.rows.find(row => row.project === other);
    assert.ok(externalRow);
    const location = await visit({ type: 'locate', threadId: externalRow.id });
    assert.ok(location.answer?.type === 'locate' && location.answer.cwd === other);
    assert.equal(location.state.threadId, threadId);
    console.log(mode, '全局历史跨目录列出会话并核对归属，原线程保持不变');
    const projects = (await visit({ type: 'projects', cursor: null })).answer;
    assert.ok(projects?.type === 'projects');
    assert.equal(projects.projects.find(p => p.cwd === f.cwd)?.count, 2);
    assert.equal(projects.projects.find(p => p.cwd === other)?.count, 1);
    const foreign = (await visit({ type: 'browse', project: other, cursor: null })).answer;
    assert.ok(foreign?.type === 'page' && foreign.rows.length === 1);
    const viewed = await visit({ type: 'preview', project: other, threadId: foreign.rows[0].id });
    assert.ok(viewed.answer?.type === 'preview');
    assert.equal(viewed.answer.tasks[0].entries[0].text, '其他工程的私有会话');
    assert.equal(viewed.state.threadId, threadId);
    console.log(mode + ' 全部工程统计和跨工程只读预览通过，当前线程未改变');
    const external = page.rows.find(row => row.title === title);
    assert.ok(external);
    const preview = await visit({ type: 'preview', threadId: external.id });
    assert.ok(preview.answer?.type === 'preview');
    assert.equal(preview.answer.tasks[0].entries[0].text, title);
    assert.equal(preview.state.threadId, threadId);
    const switched = await visit({ type: 'switch', threadId: external.id });
    assert.equal(switched.state.threadId, external.id);
    await visit({ type: 'send', threadId: external.id, text: '继续 CLI 的任务' });
    const continued = await waitState(s => !s.turnId);
    assert.equal(continued.tasks.length, 2);
    assert.equal(continued.threadId, external.id);
    assert.equal((await visit({ type: 'switch', threadId })).state.tasks.length, 4);
    assert.equal(f.count, 9);
    console.log(`${mode} 工程筛选、只读预览、切换 CLI 会话并继续、切回原线程均通过`);
    // 使用两个独立来源的会话，实际经历预览、恢复、断线重连和新提交。只比较时间与顺序，
    // 因为已加载的线程会自然从 notLoaded 变为 idle，不应影响历史列表。
    const order = async () => {
      const reply = (await visit({ type: 'browse', cursor: null })).answer;
      assert.ok(reply?.type === 'page');
      return reply.rows.map(({ id, updated }) => ({ id, updated }));
    };
    const before = await order();
    assert.equal(before[0].id, external.id);
    assert.ok(before[0].updated > before[1].updated && before[1].updated > 0);
    await sleep(1100);
    const activeBefore = (await visit()).state.history;
    await visit({ type: 'preview', threadId });
    await visit({ type: 'switch', threadId: external.id });
    const old = await visit({ type: 'switch', threadId });
    assert.deepEqual(old.state.history, activeBefore);
    assert.deepEqual(await order(), before);
    await visit({ type: 'stop' });
    await until(() => !existsSync('/proc/' + restored.pid), '等待旧常驻进程退出');
    assert.equal((await visit()).state.threadId, threadId);
    assert.deepEqual(await order(), before);
    console.log(mode + ' 打开旧会话、切换和冷启动均保持原提交时间和顺序');

    writeFileSync(join(f.cwd, 'example.ts'), 'const value = 1;\n');
    writeFileSync(join(f.cwd, 'removed.txt'), '旧的文件\n');
    f.setNext('wait');
    const submission = await visit({ type: 'send', threadId, text: '运行文件变更回归测试' });
    await f.waitRequest();
    const during = await order();
    await sleep(1200); // 故意拉开提交和完成时间，检测错误地使用 updatedAt 的实现。
    f.release(false, ['*** Begin Patch', '*** Update File: example.ts', '@@', '-const value = 1;',
      '+const value = 2;', '*** Add File: added.txt', '+新的文件', '*** Delete File: removed.txt', '*** End Patch'].join('\n'));
    const changed = await waitState(s => !s.turnId);
    const edit = changed.tasks.at(-1)?.entries.find(e => e.kind === 'files');
    assert.equal(edit?.status, 'completed');
    assert.deepEqual(edit?.changes?.map(c => c.kind?.type).sort(), ['add', 'delete', 'update']);
    assert.equal(readFileSync(join(f.cwd, 'example.ts'), 'utf8'), 'const value = 2;\n');
    assert.equal(existsSync(join(f.cwd, 'removed.txt')), false);
    assert.ok(changed.supportsChangeText);
    const opened = await visit({ type: 'changeText', path: 'example.ts' });
    assert.deepEqual(opened.answer, { type: 'changeText', text: 'const value = 2;\n' });
    assert.equal(opened.state.threadId, threadId);
    const missing = await visit({ type: 'changeText', path: 'removed.txt' });
    assert.deepEqual(missing.answer, { type: 'changeText', text: null });
    const after = await order();
    assert.equal(after[0].id, threadId);
    // 服务端分别记录轮次开始和用户提交，秒级时间可能跨秒。完成任务必须保持提交时间不变。
    assert.deepEqual(after, during);
    assert.ok(Math.abs(after[0].updated - changed.tasks.at(-1)!.startedAt! * 1000) <= 1000);
    assert.ok(Math.abs(after[0].updated - submission.state.history[0].updated) <= 1000);
    assert.ok(after[0].updated > before[0].updated);
    assert.deepEqual(after[1], before[0]);
    const replay = (await visit({ type: 'preview', threadId })).answer;
    assert.ok(replay?.type === 'preview');
    assert.deepEqual(replay.tasks.at(-1)?.entries.find(e => e.kind === 'files')?.changes, edit.changes);
    assert.deepEqual(await order(), after);
    console.log(mode + ' 真实文件增删改、打开文件读取执行端正文、历史补丁、仅提交置顶和延迟完成均通过');
    await visit({ type: 'stop' });
    await until(() => !existsSync(paths.socket), '关闭测试服务');
    child = undefined;
  } finally {
    // 只清理本次生成的目录及其中的进程，避免影响其他工作区。
    if (child && existsSync(paths.socket)) {
      try { process.kill(child, 'SIGTERM'); } catch { /* 进程可能已退出 */ }
      await sleep(300);
    }
    transport?.close();
    f.close();
    if (!existsSync(paths.socket)) {
      rmSync(paths.dir, { recursive: true, force: true });
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
