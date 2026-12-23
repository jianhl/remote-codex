/** 三个独立入口保持同时在线。真实 CLI 的回答、审批和追加事件必须到达同一个任务。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { projectPaths } from '../src/paths';
import { connectTarget, selectTarget, type Target } from '../src/target';
import type { Client } from '../src/client';
import type { State } from '../src/protocol';
import { createFixture, until } from './fixture';
import { sshTransport } from './transport';

async function main() {
  assert.ok(process.env.WSL_DISTRO_NAME, '请在本机 WSL 内运行共享测试');
  // 测试目录随机生成。启动器设置独立账号目录，三个入口使用相同的 Linux 用户身份。
  delete process.env.CODEX_HOME;
  const f = await createFixture();
  const paths = projectPaths(f.cwd);
  const ssh = await sshTransport(f.dir);
  const dist = join(__dirname, '../dist');
  // 两个非登录入口只通过精简 PATH 查找测试 CLI，使用同一存储，SSH 通过目录别名进入。
  writeFileSync(join(f.dir, 'relay.cjs'), 'process.env.REMOTE_CODEX_HOME = ' + JSON.stringify(process.env.REMOTE_CODEX_HOME)
    + '; process.env.PATH = ' + JSON.stringify(f.dir + ':/usr/bin:/bin')
    + '; require(' + JSON.stringify(join(dist, 'relay.cjs')) + ');');
  const alias = join(f.dir, 'ssh-project');
  symlinkSync(f.cwd, alias);
  const windows = (file: string) => execFileSync('wslpath', ['-w', file], { encoding: 'utf8' }).trim();
  const clients: Client[] = [];
  const states: State[] = [];
  const connect = async (n: number, target: Target, dir = dist) => {
    clients[n] = await connectTarget(target, s => { states[n] = s; }, () => {}, false, dir);
    await until(() => states[n]?.ready, '客户端 ' + n + ' 就绪');
    await clients[n].send({ type: 'presence', visible: true, timeoutSeconds: 10, decision: 'accept' });
  };
  const all = (predicate: (s: State) => boolean) => states.length === 3 && states.every(predicate);
  const agree = () => {
    for (const s of states) {
      const ids = (x: State) => [x.pid, x.codexPid, x.threadId, x.turnId];
      assert.deepEqual(ids(s), ids(states[0]));
    }
  };
  const native = selectTarget(f.cwd, { executable: f.executable }, false, false);
  const mapped = selectTarget(f.dir, { sshConfig: ssh.clientConfig,
    mappings: [{ localFolder: f.dir, remoteFolder: alias, sshHost: 'test-shared',
      relayPath: join(f.dir, 'relay.cjs') }] }, false, false);
  const viaSSH = (n: number) => connect(n, mapped);
  const viaWSL = (n: number) => connect(n, selectTarget(windows(f.cwd),
    { distribution: process.env.WSL_DISTRO_NAME }, true, true), windows(f.dir));
  const stop = async () => {
    const pid = states[0].pid;
    await clients[0].send({ type: 'stop' });
    await until(() => !existsSync('/proc/' + pid), '停止试验服务');
    for (const client of clients) client.dispose();
    states.length = clients.length = 0;
  };
  try {
    await connect(0, native);
    const catalog = await clients[0].send({ type: 'models' });
    assert.ok(catalog?.type === 'models');
    const model = catalog.models.find(m => m.efforts.includes('max') && m.tiers?.some(t => t.id === 'priority'));
    assert.ok(model);
    await clients[0].send({ type: 'send', text: '第一台电脑提交', threadId: null,
      model: model.id, effort: 'max', serviceTier: 'priority' });
    await f.waitRequest();
    const { pid, threadId, turnId } = states[0];
    assert.ok(threadId && turnId);
    await viaSSH(1);
    await viaWSL(2);
    await until(() => all(s => s.connections === 3 && s.turnId === turnId), '三条连接收到同一轮次');
    agree();
    assert.ok(all(s => s.model === model.id && s.effort === 'max' && s.serviceTier === 'priority'));
    // 两个映射入口都必须查询执行端，不能使用客户端上同名的文件或混入状态广播。
    const png = readFileSync(join(__dirname, 'fixtures/示例.png'));
    writeFileSync(join(f.cwd, '工程 截图.png'), png);
    for (const c of clients.slice(1)) {
      const image = await c.send({ type: 'image', source: encodeURIComponent('工程 截图.png') });
      assert.ok(image?.type === 'image');
      assert.deepEqual(Buffer.from(image.base64, 'base64'), png);
    }
    assert.ok(all(s => s.turnId === turnId && !JSON.stringify(s).includes(png.toString('base64').slice(0, 80))));
    console.log('三端共享模型、强度和速度，WSL、SSH 两个映射入口逐字节读取执行端图片通过');
    await clients[1].send({ type: 'switch', threadId });
    assert.equal(f.count, 1);
    await clients[2].send({ type: 'steer', text: '本机追加指令', threadId, turnId });
    // 某些 CLI 在收到 steer 后主动断开当前模型请求，另一些在下一次工具返回后处理。
    await delay(400);
    if (f.count === 1) f.release();
    await until(() => all(s => !s.turnId && s.tasks[0].entries.some(e => e.text === '本机追加指令')), '三端均看到追加内容');
    assert.equal(states[1].tasks.length, 1);
    for (const s of states) assert.deepEqual(s.tasks[0].entries.filter(e => e.text === '本机追加指令').map(e => e.status), [undefined]);
    await assert.rejects(clients[0].send({ type: 'steer', text: '过期指令', threadId, turnId }), /已结束/);
    console.log('本机、WSL 和 SSH 三端共享正在执行的任务，原轮次追加成功，过期消息已拦截');

    f.setNext('wait');
    await clients[1].send({ type: 'send', text: '另一台电脑继续提交', threadId });
    await f.waitRequest();
    f.ask();
    await until(() => all(s => !!s.approvals[0]?.questions), '三端收到提问');
    agree();
    const question = states[0].approvals[0].token;
    const answers = await Promise.allSettled([0, 2].map(n =>
      clients[n].send({ type: 'answer', token: question, answers: [n ? '详细' : '简短'] })));
    assert.equal(answers.filter(r => r.status === 'fulfilled').length, 1);
    await until(() => all(s => !s.turnId && !s.approvals.length), '问题在全部窗口关闭');
    console.log('两端并发回答同一问题，仅一份回复成功，所有窗口同步完成');

    f.setNext('wait');
    await clients[2].send({ type: 'send', threadId, access: 'ask', text: '测试跨电脑审批' });
    await f.waitRequest();
    clients[2].dispose();
    f.release(true);
    await until(() => states[0].approvals.length && states[1].approvals.length, '发起端离线后其余两端收到审批');
    const token = states[0].approvals[0].token;
    const decisions = await Promise.allSettled([0, 1].map(n => clients[n].send({ type: 'decide', token, decision: 'accept' })));
    assert.equal(decisions.filter(r => r.status === 'fulfilled').length, 1);
    await until(() => !states[1].turnId, '处理审批');
    assert.equal(readFileSync(join(f.cwd, 'approved.txt'), 'utf8'), 'remote-codex-approved');
    await connect(2, mapped);
    await until(() => all(s => s.connections === 3 && !s.turnId && s.tasks.length === 3), '第三台电脑重新接入');
    agree();
    assert.equal(states[2].pid, pid);
    assert.equal(states[2].threadId, threadId);
    console.log('发起端关闭后其他两端并发审批，仅一次生效；重新接入同一个后台和会话');
    await stop();

    // 模拟主机重启后套接字和进程都不存在。任一入口都能先启动，后加入的窗口无需自己的 CLI。
    const count = f.count;
    for (const [first, second] of [[viaSSH, viaWSL], [viaWSL, viaSSH]]) {
      await first(0);
      await Promise.all([second(1), connect(2, { ...native, settings: { executable: join(f.dir, 'missing-cli') } })]);
      await until(() => all(s => s.connections === 3 && s.ready), '冷启动后三端就绪');
      agree();
      assert.equal(states[0].cwd, paths.cwd);
      assert.equal(states[0].threadId, threadId);
      assert.ok(states[0].codexPid);
      assert.equal(f.count, count);
      console.log(first === viaSSH ? 'SSH' : 'WSL', '先启动，三端共用服务', states[0].pid, '和 Codex', states[0].codexPid, '，原会话未重发');
      await stop();
    }
  } finally {
    for (const client of clients) client?.dispose();
    if (states[0] && existsSync(paths.socket)) {
      try { process.kill(states[0].pid, 'SIGTERM'); } catch { /* 已经退出 */ }
      await delay(350);
    }
    ssh.close();
    f.close();
    if (!existsSync(paths.socket)) {
      rmSync(paths.dir, { recursive: true, force: true });
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
