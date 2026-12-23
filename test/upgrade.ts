/** 用已发布的旧 VSIX 和本地模型验证隔离边界。新旧进程都在本次测试专用的 HOME 内运行。 */
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Client } from '../src/client';
import { projectPaths, type Paths } from '../src/paths';
import { idleForUpgrade, version, type State } from '../src/protocol';
import { createFixture, until } from './fixture';

async function check(oldVersion: string) {
  const f = await createFixture();
  const originalHome = process.env.HOME;
  process.env.HOME = f.dir;
  const paths = projectPaths(f.cwd);
  const legacy = join(f.dir, 'agent.cjs');
  const cli = join(f.dir, 'old-cli');
  const store = join(f.dir, '.codex');
  const clients: Client[] = [];
  let child: ReturnType<typeof spawn> | undefined;
  const connect = async (address: Paths, upgradePid?: number) => {
    let latest: State | undefined;
    const start = () => ({ executable: f.executable, agentFile: join(__dirname, '../dist/agent.cjs') });
    const client = await Client.connect(address, s => { latest = s; }, () => {},
      address === paths ? start : undefined, upgradePid);
    clients.push(client);
    await until(() => latest?.ready, '等待常驻服务');
    return { client, get state() { return latest!; } };
  };
  try {
    mkdirSync(store, { mode: 0o700 });
    copyFileSync(join(f.dir, 'codex-home', 'config.toml'), join(store, 'config.toml'));
    writeFileSync(cli, readFileSync(f.executable, 'utf8').replace(join(f.dir, 'codex-home'), store), { mode: 0o700 });
    writeFileSync(legacy, execFileSync('unzip', ['-p', 'remote-codex-' + oldVersion + '.vsix', 'extension/dist/agent.cjs']));
    child = spawn(process.execPath, [legacy, cli, f.cwd, 'standalone'], {
      env: { ...process.env, CODEX_HOME: store, REMOTE_CODEX_HOME: undefined }, stdio: ['ignore', 'ignore', 'inherit'],
    });
    const root = join(f.dir, '.remote-codex');
    const find = () => readdirSync(root).find(d => existsSync(join(root, d, 'agent.sock')));
    await until(find, '旧客户端套接字');
    const dir = join(root, find()!);
    assert.notEqual(dir, paths.dir);
    const socket = join(dir, 'agent.sock');
    const old = await connect({ ...paths, dir, socket });
    await old.client.send({ type: 'send', text: '保留这次任务', threadId: null });
    await f.waitRequest();
    const { pid, threadId, turnId } = old.state;
    assert.ok(threadId && turnId);
    const index = join(dir, 'threads.json');
    const before = readFileSync(index, 'utf8');

    const [first, second] = await Promise.all([connect(paths, pid), connect(paths)]);
    assert.equal(first.state.isolated, true);
    assert.equal(first.state.agentVersion, version);
    assert.notEqual(first.state.pid, pid);
    assert.equal(first.state.pid, second.state.pid);
    assert.equal(first.state.threadId, null);
    assert.deepEqual(first.state.history, []);
    const page = await first.client.send({ type: 'browse', cursor: null, all: true });
    assert.ok(page?.type === 'page' && !page.rows.length);
    await assert.rejects(first.client.send({ type: 'switch', threadId }));
    assert.equal(first.state.threadId, null);
    assert.equal(old.state.turnId, turnId);
    assert.equal(readFileSync(index, 'utf8'), before);
    await second.client.send({ type: 'stop' });
    await until(() => !existsSync(paths.socket), '新服务退出');
    assert.ok(existsSync(socket));
    const answer = f.release();
    await until(() => idleForUpgrade(old.state), '原任务完成');
    assert.ok(old.state.tasks.some(t => t.entries.some(e => e.text === answer)));
    assert.equal(f.count, 1);
    await old.client.send({ type: 'stop' });
    await until(() => !existsSync(socket), '测试旧服务退出');
    console.log(oldVersion + ' → ' + version + '，新窗口共用独立服务，未接管旧会话，停止新服务后原任务照常完成');
  } finally {
    for (const client of clients) client.dispose();
    if (child?.exitCode === null) child.kill();
    if (existsSync(paths.socket)) {
      const control = await Client.connect(paths, () => {}, () => {}).catch(() => undefined);
      await control?.send({ type: 'stop' }).catch(() => {});
      control?.dispose();
    }
    f.close();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await until(() => !existsSync(paths.socket) && (child?.exitCode !== null || child.signalCode), '清理测试进程');
    rmSync(f.dir, { recursive: true, force: true });
  }
}
async function main() {
  const versions = process.argv.slice(2);
  for (const previous of versions.length ? versions : ['0.1.25']) {
    assert.match(previous, /^\d+\.\d+\.\d+$/);
    await check(previous);
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
