/** 从旧 VSIX 提取真实旧服务，覆盖“只升级前端，后台还在运行”的路径。
 * 使用独立 CODEX_HOME 和本地模型。测试只管理随机工程，绝不连接用户工作区。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { Client, type Start } from '../src/client';
import { projectPaths } from '../src/paths';
import { idleForUpgrade, needsServiceUpgrade, version, type State } from '../src/protocol';
import { createFixture, until } from './fixture';

async function check(oldVersion: string) {
  const f = await createFixture();
  process.env.CODEX_HOME = join(f.dir, 'codex-home');
  const paths = projectPaths(f.cwd);
  const clients: Client[] = [];
  const legacy = join(f.dir, 'agent.cjs');
  const start = () => ({ executable: f.executable, agentFile: join(__dirname, '../dist/agent.cjs') });
  const connect = async (launch: Start, pid?: number) => {
    let latest: State | undefined;
    const client = await Client.connect(paths, s => { latest = s; }, () => {}, launch, pid);
    clients.push(client);
    await until(() => latest?.ready, '等待常驻服务');
    return { client, get state() { return latest!; } };
  };
  try {
    writeFileSync(legacy, execFileSync('unzip', ['-p', 'remote-codex-' + oldVersion + '.vsix', 'extension/dist/agent.cjs']));
    const old = await connect(() => ({ executable: f.executable, agentFile: legacy }));
    assert.ok(needsServiceUpgrade(old.state));
    const pid = old.state.pid;
    const expected = old.state.supportsSettings ? 'ask' : 'full';
    await old.client.send({ type: 'send', text: '保留这次任务', threadId: null, ...(old.state.supportsSettings && { access: 'ask' }) });
    await f.waitRequest();
    const id = old.state.threadId;
    assert.ok(id && old.state.turnId);
    // 即使宿主已看到空闲快照，执行端仍会再次检查任务。不能让另一台电脑打断它。
    const busy = await connect(() => assert.fail('执行中不应启动新进程'), pid);
    assert.equal(busy.state.pid, pid);
    assert.equal(busy.state.turnId, old.state.turnId);
    assert.equal(f.count, 1);
    const completed = f.release();
    await until(() => idleForUpgrade(old.state), '旧任务完成');
    const different = await connect(() => assert.fail('旧 PID 不匹配时不应启动新进程'), pid + 1);
    assert.equal(different.state.pid, pid);
    await assert.rejects(connect(() => ({ ...start(), executable: join(f.dir, 'missing') }), pid), /ENOENT/);
    assert.equal((await connect(start)).state.pid, pid);
    const before = JSON.parse(readFileSync(paths.index, 'utf8'));
    // 两个窗口同时升级，同一个工程最终只允许一份服务。
    const [upgraded, joined] = await Promise.all([connect(start, pid), connect(start, pid)]);
    const current = upgraded.state;
    assert.notEqual(current.pid, pid);
    assert.equal(current.pid, joined.state.pid);
    assert.equal(current.agentVersion, version);
    assert.equal(current.threadId, id);
    assert.equal(current.historySnapshot, true);
    assert.equal(current.access, 'inherit');
    assert.equal(needsServiceUpgrade(current), false);
    assert.ok(current.tasks.some(t => t.entries.some(e => e.text === completed)));
    assert.deepEqual(JSON.parse(readFileSync(paths.index, 'utf8')), before);
    assert.equal(f.count, 1);
    const page = await upgraded.client.send({ type: 'files', directory: '' });
    assert.equal(page?.type, 'files');
    f.setNext('wait');
    await upgraded.client.send({ type: 'send', threadId: id, text: '接续原线程并核对权限' });
    await f.waitRequest();
    assert.equal(upgraded.state.access, expected);
    assert.equal(upgraded.state.threadId, id);
    f.release();
    await until(() => idleForUpgrade(upgraded.state), '接续后完成');
    await upgraded.client.send({ type: 'switch', threadId: null });
    assert.equal(upgraded.state.access, 'inherit');
    assert.equal(joined.state.threadId, id);
    await upgraded.client.send({ type: 'stop' });
    await until(() => !existsSync(paths.socket), '升级后正常退出');
    await delay(700);
    assert.equal(existsSync(paths.socket), false, '重复升级不能在退出后再次启动进程');
    console.log(oldVersion + ' → ' + version + '，运行中保护、错误路径、并发更新、原会话和权限恢复、默认跟随 Codex 通过');
  } finally {
    for (const client of clients) client.dispose();
    if (existsSync(paths.socket)) {
      const control = await Client.connect(paths, () => {}, () => {}).catch(() => undefined);
      await control?.send({ type: 'stop' }).catch(() => {});
      control?.dispose();
    }
    f.close();
    await delay(500);
    if (!existsSync(paths.socket)) {
      rmSync(paths.dir, { recursive: true, force: true });
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
}
async function main() {
  const versions = process.argv.slice(2);
  for (const previous of versions.length ? versions : ['0.1.11', '0.1.12']) {
    assert.match(previous, /^\d+\.\d+\.\d+$/);
    await check(previous);
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
