/**
 * 用真实的 Codex App Server 测试官方界面的传输层。
 * 两次连接之间彻底退出启动器，且没有常驻前端代替用户接收审批。
 * 不调用真实账号，所有测试文件（包括安装的启动器）都在临时目录内。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { AppServer } from '../src/rpc';
import { serverPid, stopIdle } from '../src/maintenance';
import { installBridge } from '../src/runtime';
import type { Id } from '../src/protocol';
import { createFixture, until } from './fixture';

async function main() {
  const f = await createFixture();
  const base = join(f.dir, 'official');
  process.env.CODEX_HOME = join(f.dir, 'codex-home');
  const bundle = join(__dirname, '../dist/bridge.cjs');
  const cli = installBridge(f.executable, '1.0.0', bundle, base);
  const options = { cwd: f.cwd, sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user' };
  let approval: { id: Id; command?: string } | undefined;
  let completed = 0;
  let client: AppServer | undefined;

  async function connect() {
    const conn = new AppServer(cli, f.cwd, (method, params, id) => {
      if (method === 'item/commandExecution/requestApproval' && id !== undefined)
        approval = { id, command: params.command };
      if (method === 'turn/completed') completed++;
    }, () => {});
    client = conn;
    await conn.initialize();
    return conn;
  }

  async function disconnect(conn: AppServer) {
    const pid = conn.pid;
    conn.close();
    await until(() => !existsSync('/proc/' + pid), '确认桥接进程已退出');
    client = undefined;
  }

  try {
    assert.match(execFileSync(cli, ['--version'], { encoding: 'utf8' }), /codex/i);
    const a = await connect();
    const pid = serverPid(base);
    assert.ok(pid);
    const threadId = (await a.request<{ thread: { id: string } }>('thread/start', options)).thread.id;
    const turn = (conn: AppServer, text: string) => conn.request('turn/start', {
      threadId, input: [{ type: 'text', text, text_elements: [] }],
    });
    await turn(a, '离线审批');
    await f.waitRequest();
    await disconnect(a);
    assert.equal(serverPid(base), pid);
    await assert.rejects(stopIdle(base), /已取消停服/);
    f.release(true);
    await wait(700);
    // 模拟扩展升级时刷新启动器，服务自身不能被重启。
    installBridge(f.executable, '1.1.0', bundle, base);
    const b = await connect();
    await b.request('thread/resume', { threadId, excludeTurns: true });
    const request = await until(() => approval, '常驻服务重放审批');
    assert.equal(serverPid(base), pid);
    assert.match(request.command ?? '', /approved\.txt/);
    const marker = join(f.cwd, 'approved.txt');
    assert.equal(existsSync(marker), false);
    b.reply(request.id, { decision: 'decline' });
    await until(() => completed === 1, '拒绝后完成');
    assert.equal(existsSync(marker), false);
    console.log('离线审批恢复通过，原始请求 ID 为 ' + request.id + '，拒绝后未写文件。');

    f.setNext('wait');
    await turn(b, '关闭后继续');
    await f.waitRequest();
    await disconnect(b);
    const expected = f.release();
    await wait(800);
    const c = await connect();
    await c.request('thread/resume', { threadId, excludeTurns: true });
    const result = await c.request<{ data: { status: string; items: { text?: string }[] }[] }>(
      'thread/turns/list', { threadId, sortDirection: 'desc', itemsView: 'full', limit: 5 });
    assert.equal(result.data.length, 2);
    assert.equal(result.data[0].status, 'completed');
    assert.equal(result.data[0].items.at(-1)?.text, expected);
    assert.equal(f.count, 3);
    assert.equal(serverPid(base), pid);
    await disconnect(c);
    assert.equal(await stopIdle(base), true);
    assert.equal(await stopIdle(base), false);
    console.log('三次独立连接共用 Codex ' + pid + '，离线完成、更新保活、忙时拒绝停服和空闲停服通过。');
  } finally {
    client?.close();
    // 限定本次随机测试目录，测试断言失败也不能把自己的后台留在用户环境内。
    const pid = serverPid(base);
    if (pid) { process.kill(pid, 'SIGTERM'); await wait(500); }
    f.close();
    if (!serverPid(base)) rmSync(f.dir, { recursive: true, force: true });
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
