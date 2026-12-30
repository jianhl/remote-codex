import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '../src/client';
import { codexHome, checkCodexHome, linkCodexLogin } from '../src/codexRuntime';
import { projectPaths } from '../src/paths';
import { idleForUpgrade, needsServiceUpgrade, type State } from '../src/protocol';
import { finishStart, stageStart, takeStart } from '../src/recovery';
import { connectTarget, type Target } from '../src/target';
import { until } from './fixture';

const execute = promisify(execFile);
const bundle = join(__dirname, '../dist');
const unix = { skip: process.platform === 'win32' };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'rc-start-'));
  const local = join(home, "中文 ' & $project");
  mkdirSync(local);
  const previous = { ...process.env };
  process.env.HOME = home;
  delete process.env.REMOTE_CODEX_HOME;
  process.env.CODEX_HOME = join(home, '.codex');
  const executable = join(home, 'local CLI');
  const target: Target = { kind: 'native', folder: local, local, settings: {
    executable, mappings: [{ localFolder: '/private', remoteFolder: '/unrelated' }],
  } };
  t.after(() => {
    for (const key of ['HOME', 'CODEX_HOME', 'REMOTE_CODEX_HOME']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(home, { recursive: true, force: true });
  });
  return { home, target, executable };
}

test('终端入口只接受一次性请求 ID，拒绝路径或命令', () => {
  for (const id of ['../test', 'ac'.repeat(16) + ';command', '/tmp/example', '']) {
    assert.throws(() => takeStart(id), /无效/);
  }
});

test('启动请求仅供本次使用，超时、关闭终端和退出后不会丢失具体错误', unix, async t => {
  const { home, target } = fixture(t);
  const s = stageStart(target, bundle);
  const dir = join(home, '.remote-codex', 'start-' + s.id);
  assert.match(s.id, /^[a-f0-9]{32}$/);
  assert.ok(!existsSync(join(dir, 'start.sh')));
  const request = join(dir, 'request.json');
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(request).mode & 0o777, 0o600);
  const json = readFileSync(request, 'utf8');
  assert.ok(!json.includes('unrelated'));
  const signal = AbortSignal.timeout(1000);
  await assert.rejects(s.wait(signal, () => true), /已关闭/);
  await assert.rejects(s.wait(AbortSignal.abort()), /未完成/);
  writeFileSync(request, JSON.stringify({ ...JSON.parse(json), expires: Date.now() - 1 }));
  assert.throws(() => takeStart(s.id), /过期/);
  assert.throws(() => takeStart(s.id), { code: 'ENOENT' });
  finishStart(s.id, '请重新配置 CLI');
  await assert.rejects(s.wait(signal, () => true), /重新配置 CLI/);
  s.dispose();
  assert.ok(!existsSync(dir));
});

test('普通 CODEX_HOME、标准默认目录和覆盖启动参数的包装脚本不能接管独立存储', unix, t => {
  const { home, target } = fixture(t);
  const dir = codexHome();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(process.env.CODEX_HOME!);
  assert.throws(() => checkCodexHome(dir, process.env.CODEX_HOME), /不同的存储/);
  const first = projectPaths(target.local);
  process.env.CODEX_HOME = join(home, 'standard');
  assert.equal(first.socket, projectPaths(target.local).socket);
  symlinkSync(join(home, '.codex'), join(home, 'alias'));
  for (const bad of [process.env.CODEX_HOME, join(home, '.codex'), join(home, 'alias'), 'relative']) {
    process.env.REMOTE_CODEX_HOME = bad;
    assert.throws(() => codexHome(), /独立/);
  }
  process.env.REMOTE_CODEX_HOME = join(home, 'second');
  assert.notEqual(first.socket, projectPaths(target.local).socket);
});

test('默认只链接 Codex 登录，首次登录、原子换新及退出后仍跟随同一文件', unix, t => {
  const { home } = fixture(t);
  delete process.env.CODEX_HOME;
  const dir = codexHome();
  const standard = join(home, '.codex');
  const source = join(standard, 'auth.json');
  const login = join(dir, 'auth.json');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  linkCodexLogin(dir);
  assert.ok(!existsSync(standard));
  mkdirSync(standard, { mode: 0o700 });
  writeFileSync(source, 'first', { mode: 0o600 });
  for (const name of ['config.toml', 'state_5.sqlite', 'sessions']) {
    writeFileSync(join(standard, name), 'private');
    assert.ok(!existsSync(join(dir, name)));
  }
  linkCodexLogin(dir);
  assert.ok(lstatSync(login).isSymbolicLink());
  assert.equal(realpathSync(login), source);
  writeFileSync(source + '.new', 'second', { mode: 0o600 });
  renameSync(source + '.new', source);
  assert.equal(readFileSync(login, 'utf8'), 'second');
  rmSync(source);
  assert.ok(!existsSync(login));
  linkCodexLogin(dir);
  writeFileSync(source, 'third', { mode: 0o600 });
  assert.equal(readFileSync(login, 'utf8'), 'third');
});

test('保留旧版独立登录和显式配置的独立环境，不把登录链接改指其他账号', unix, t => {
  const { home } = fixture(t);
  const dir = codexHome();
  const login = join(dir, 'auth.json');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  process.env.CODEX_HOME = 'relative';
  assert.throws(() => linkCodexLogin(dir), /绝对路径/);
  process.env.CODEX_HOME = join(home, '.codex');
  writeFileSync(login, 'existing', { mode: 0o600 });
  linkCodexLogin(dir);
  assert.equal(readFileSync(login, 'utf8'), 'existing');
  assert.ok(lstatSync(login).isFile());
  rmSync(login);
  linkCodexLogin(dir);
  process.env.CODEX_HOME = join(home, 'different');
  assert.throws(() => linkCodexLogin(dir), /CODEX_HOME/);
  process.env.REMOTE_CODEX_HOME = join(home, 'custom');
  mkdirSync(codexHome(), { mode: 0o700 });
  linkCodexLogin(codexHome());
  assert.equal(lstatSync(join(codexHome(), 'auth.json'), { throwIfNoEntry: false }), undefined);
});

test('终端启动复用宿主登录，退出后不再用缓存账号，重新登录无需重启', unix, async t => {
  const { target, executable, home } = fixture(t);
  const account = join(home, 'Codex 登录');
  process.env.CODEX_HOME = account;
  mkdirSync(account, { mode: 0o700 });
  const login = join(account, 'auth.json');
  writeFileSync(login, 'test-login', { mode: 0o600 });
  const paths = projectPaths(target.local);
  const record = join(target.local, 'requests');
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const env = process.env;
// 模拟会一直返回启动时账号的 CLI。
const signedIn = fs.existsSync(env.CODEX_HOME + '/auth.json') && fs.readFileSync(env.CODEX_HOME + '/auth.json', 'utf8') === 'test-login';
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  fs.appendFileSync('requests', JSON.stringify({ method, home: env.CODEX_HOME, sqlite: env.CODEX_SQLITE_HOME,
    thread: env.CODEX_THREAD_ID, session: env.CODEX_SESSION_ID, tool: env.CODEX_TOOL_CALL_ID, origin: env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE }) + '\\n');
  const result = method === 'account/read' ? { account: signedIn ? { type: 'chatgpt' } : null }
    : { codexHome: env.CODEX_HOME, data: [], nextCursor: null };
  if (id) console.log(JSON.stringify({ id, result }));
});
`, { mode: 0o700 });
  let pid = 0;
  let client: Client | undefined;
  try {
    for (const reconnect of [false, true]) {
      const s = stageStart(target, bundle);
      try {
        const { stdout } = await execute(process.execPath, [s.helper, s.id], {
          cwd: home, timeout: 12000, env: { ...process.env,
            // 非登录的 Linux 宿主能直接运行 Node，npm 的 /usr/bin/env node 却可能找不到解释器。
            PATH: process.platform === 'linux' ? home : process.env.PATH,
            CODEX_HOME: join(home, 'unrelated'), CODEX_SQLITE_HOME: 'foreign', CODEX_THREAD_ID: 'other',
            CODEX_SESSION_ID: 'old', CODEX_TOOL_CALL_ID: 'other', CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'foreign' },
        });
        await s.wait(AbortSignal.timeout(1000));
        assert.match(stdout, /服务已就绪/);
        if (!reconnect) {
          client = await Client.connect(paths, state => { pid = state.pid; }, () => {});
          assert.ok(pid > 0);
          const usage = await client.send({ type: 'usage' });
          assert.ok(usage?.type === 'usage' && usage.status === 'ok');
          rmSync(login);
          assert.deepEqual(await client.send({ type: 'usage' }), { type: 'usage', status: 'signedOut' });
          await assert.rejects(client.send({ type: 'send', threadId: null, text: '不要发给缓存账号' }), /codex login/);
          writeFileSync(login, 'test-login', { mode: 0o600 });
          assert.deepEqual(await client.send({ type: 'usage' }), usage);
          rmSync(executable);
        } else assert.ok(stdout.includes('PID ' + pid));
      } finally { s.dispose(); }
    }
    const requests = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(requests[0], { method: 'initialize', home: join(home, '.remote-codex', 'codex-home') });
    assert.ok(!requests.some(r => /^(thread|turn)\/(start|resume|steer)$/.test(r.method)));
    assert.ok(!existsSync(join(home, '.codex')));
  } finally {
    if (!client && existsSync(paths.socket)) client = await Client.connect(paths, () => {}, () => {});
    await client?.send({ type: 'stop' });
    client?.dispose();
    await until(() => !existsSync(paths.socket), '测试服务关闭');
  }
});

test('运行中发现标准插件更新，空闲后只升级一次，保留会话，支持插件版本回退', unix, async t => {
  const { home, target } = fixture(t);
  const paths = projectPaths(target.local);
  const root = join(home, 'extensions');
  const install = (version: string) => {
    const name = 'openai.chatgpt-' + version;
    const arch = (process.platform === 'darwin' ? 'macos-' : 'linux-') + (process.arch === 'arm64' ? 'aarch64' : 'x86_64');
    const dir = join(root, name, 'bin', arch);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const thread = { id: 'saved', cwd: process.cwd(), status: { type: 'idle' } };
const turn = { id: 'one', status: 'completed', items: [] };
require('node:readline').createInterface({ input: process.stdin }).on('line', raw => {
  const { id, method, params } = JSON.parse(raw);
  if (!id) return;
  fs.appendFileSync('methods', method + (params?.ephemeral ? '/ephemeral' : '') + '\\n');
  const result = {
    'initialize': { userAgent: 'remote_codex_vscode/${version} (test)', codexHome: process.env.CODEX_HOME },
    'thread/start': { thread, model: 'test' },
    'turn/start': { turn: { ...turn, status: 'inProgress' } },
    'thread/read': { thread },
    'thread/turns/list': { data: [turn] },
    'thread/loaded/list': { data: [], nextCursor: null },
  }[method] || {};
  console.log(JSON.stringify({ id, result }));
  if (method === 'turn/start') {
    const watch = setInterval(() => {
      if (!fs.existsSync('finish')) return;
      clearInterval(watch);
      console.log(JSON.stringify({ method: 'turn/completed', params: { threadId: thread.id, turn } }));
    }, 30);
  }
});
`, { mode: 0o700 });
    return name;
  };
  const register = (relativeLocation: string) => writeFileSync(join(root, 'extensions.json'),
    JSON.stringify([{ identifier: { id: 'openai.chatgpt' }, relativeLocation }]));
  const old = install('1.2.3');
  register(old);
  target.settings = { bundled: join(root, old) };
  const clients: Client[] = [];
  const connect = async (upgradePid?: number) => {
    let state!: State;
    const client = await connectTarget(target, s => { state = s; }, () => {}, false, bundle, upgradePid);
    clients.push(client);
    await until(() => state?.ready, 'CLI 就绪');
    return { client, get state() { return state; } };
  };
  try {
    const first = await connect();
    assert.deepEqual(first.state.cli, { source: 'extension', version: '1.2.3' });
    const { pid, codexPid } = first.state;
    await first.client.send({ type: 'send', text: '只发一次', threadId: null });
    register(install('1.3.0-alpha.1'));
    await until(() => !!first.state.cli?.update, '常驻进程自行发现插件更新');
    assert.ok(needsServiceUpgrade(first.state) && !idleForUpgrade(first.state));
    const during = await connect(pid);
    assert.equal(during.state.codexPid, codexPid);
    assert.equal(during.state.turnId, 'one');
    writeFileSync(join(target.local, 'finish'), '');
    await until(() => idleForUpgrade(first.state), '旧 CLI 的任务自然结束');
    const [a, b] = await Promise.all([connect(pid), connect(pid)]);
    assert.notEqual(a.state.pid, pid);
    assert.notEqual(a.state.codexPid, codexPid);
    assert.equal(a.state.pid, b.state.pid);
    assert.equal(a.state.codexPid, b.state.codexPid);
    assert.deepEqual(a.state.cli, { source: 'extension', version: '1.3.0-alpha.1' });
    assert.ok(!needsServiceUpgrade(a.state));
    assert.equal(a.state.threadId, 'saved');
    assert.equal(a.state.tasks[0]?.status, 'completed');
    register(old);
    const back = await connect(a.state.pid);
    assert.equal(back.state.cli?.version, '1.2.3');
    assert.equal(back.state.threadId, 'saved');
    const methods = readFileSync(join(target.local, 'methods'), 'utf8').trim().split('\n');
    assert.equal(methods.filter(m => m === 'thread/start/ephemeral').length, 1);
    assert.deepEqual(methods.filter(m => /^(turn|thread)\/(start|resume|interrupt|steer)$/.test(m)), ['thread/start', 'turn/start']);
    await back.client.send({ type: 'stop' });
    await until(() => !existsSync(paths.socket), '测试服务退出');
  } finally {
    for (const c of clients) c.dispose();
    if (existsSync(paths.socket)) {
      writeFileSync(join(target.local, 'finish'), '');
      let pid = 0;
      const c = await Client.connect(paths, s => { pid = s.pid; }, () => {});
      if (pid) process.kill(pid, 'SIGTERM');
      c.dispose();
      await until(() => !existsSync(paths.socket), '清理测试服务');
    }
  }
});

test('不向没有隔离标志的后台发送升级或停止命令，不把它的快照传给工作台', unix, async t => {
  const { target } = fixture(t);
  const paths = projectPaths(target.local);
  let received = '';
  const server = createServer(socket => {
    socket.on('data', chunk => { received += chunk; });
    socket.write(JSON.stringify({ type: 'state', state: { pid: 123, cwd: target.local, ready: true,
      turnId: null, approvals: [], tasks: [] } }) + '\n');
  });
  server.listen(paths.socket);
  await once(server, 'listening');
  t.after(() => server.close());
  let states = 0;
  for (const stop of [false, true]) {
    await assert.rejects(connectTarget(target, () => states++, () => {}, stop, bundle, 123), /隔离/);
  }
  assert.equal(states, 0);
  assert.equal(received, '');
});
