import { createServer, type Socket } from 'node:net';
import { closeSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { AppServer } from './rpc';
import { bundledCodex, cliIdentity, type CodexSelection } from './executable';
import { idleSeconds, verifyIdle } from './idle';
import { validIde } from './ideContext';
import { Session } from './session';
import { message, validAction, validPresence, validQuery, type Packet, type State } from './protocol';
import { pipeToken, projectPaths, tryMacLock } from './paths';

// Linux 启动器通过 flock 加锁，macOS 在本进程中加锁，Windows 由命名管道决定唯一启动者。
const windows = process.platform === 'win32';
if (!windows) process.umask(0o077);
const [, , executable, folder] = process.argv;
const follow: CodexSelection['follow'] = process.argv[6] ? JSON.parse(process.argv[6]) : undefined;
const cli: NonNullable<State['cli']> = { source: !follow ? 'custom' : follow.bundled ? 'extension' : 'standalone' };
const initialCli = follow && cliIdentity(executable);
const paths = projectPaths(folder, undefined, true, process.argv[5] ? JSON.parse(process.argv[5]) : undefined);
if (process.platform === 'darwin') {
  const fd = tryMacLock(paths.lock);
  if (fd === undefined) process.exit(0);
  process.once('exit', () => closeSync(fd));
}
const clients = new Set<Socket>();
let closing = false;
let timer: NodeJS.Timeout | undefined;
let idleTimer: NodeJS.Timeout | undefined;
// 纯输出增量只需投递给查看对应线程的连接，审批、轮次和连接状态变化仍广播到整个工程。
const streaming = new Set<string>();
let allViews = false;
let queue = Promise.resolve();

// 重新接入和用户切换、发送都可能执行 thread/resume。失败留给下次检查，队列继续工作。
function enqueueRecovery(run: () => Promise<void>) {
  const job = queue.then(() => { if (!closing) return run(); });
  queue = job.catch(() => {});
  return job;
}

const token = windows ? pipeToken(paths.dir) : undefined;
let rpc: AppServer;
let session: Session;

// 中转和编辑器都可能断开，统一由执行端观察本机插件。检测只发状态，继续使用原有的
// 空闲升级流程核对进程号、工程和权限。安装中暂时找不到新文件时不停止可用的后台。
function checkCli() {
  if (!follow || closing) return false;
  const file = bundledCodex(follow.roots);
  const current = file && cliIdentity(file);
  const update = current !== initialCli ? current : undefined;
  if (cli.update === update) return false;
  cli.update = update;
  return true;
}

// 只有最后一个连接离开且所有线程都空闲时才开始计时。检查期间有重连或新任务，
// 即使很快又回到空闲也必须重新等待整个宽限期。
function updateIdle() {
  if (closing || clients.size || !session.idle) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    return;
  }
  if (idleTimer) return;
  const ticket = idleTimer = setTimeout(async () => {
    await queue;
    if (ticket !== idleTimer) return;
    try {
      await verifyIdle(rpc.request.bind(rpc));
      if (ticket === idleTimer && !clients.size && session.idle) shutdown();
    } catch {
      // CLI 超时、仍在执行或状态不明，保留服务，下个周期再检查。
      if (ticket === idleTimer) {
        idleTimer = undefined;
        updateIdle();
      }
    }
  }, idleSeconds * 1000);
  ticket.unref();
}

function send(client: Socket, packet: Packet) {
  if (client.writable) client.write(JSON.stringify(packet) + '\n');
}
function broadcast(only?: Set<string>) {
  updateIdle();
  clearTimeout(timer);
  timer = undefined;
  allViews = false;
  for (const client of clients) {
    if (only && !session.watching(client, only)) continue;
    // 休眠的客户端不能让常驻进程无限缓冲，重连会得到更新的整份快照。
    // 留出一张 8 MiB 图片的 Base64 传输空间，防止流式快照误判正常下载为客户端休眠。
    if (client.writableLength > 16 * 1024 * 1024) client.destroy();
    else send(client, { type: 'state', state: { ...session.snapshot(client), cli } });
  }
  streaming.clear();
}
function schedule(threadId?: string) {
  if (closing) return;
  if (!clients.size) return updateIdle();
  if (threadId) streaming.add(threadId);
  else allViews = true;
  timer ??= setTimeout(() => broadcast(allViews ? undefined : streaming), 65);
}

const server = createServer(client => {
  client.on('error', () => client.destroy());
  client.on('close', () => {
    if (!clients.delete(client) || closing) return;
    session.detach(client);
    if (clients.size) broadcast();
    else updateIdle();
  });
  const join = () => {
    client.setTimeout(0);
    clients.add(client);
    session.attach(client);
    checkCli();
    broadcast();
  };
  if (windows) client.setTimeout(5000, () => client.destroy());
  else join();
  const lines = createInterface({ input: client, crlfDelay: Infinity });
  lines.on('error', () => client.destroy());
  lines.on('line', line => {
    // 允许已认证客户端附带有限大小的 PNG 草图。普通工程文件只传相对路径。
    if (line.length > (clients.has(client) ? 4400000 : 210000)) return client.destroy();
    // Windows 本机管道在核对私有凭证前不发送快照，不允许执行任何操作。
    if (!clients.has(client)) {
      if (!token || line !== token) return client.destroy();
      join();
      return;
    }
    let packet;
    try { packet = JSON.parse(line); }
    catch { return client.destroy(); }
    if (!Number.isSafeInteger(packet?.id)) return client.destroy();
    const { id, action } = packet;
    if (action?.ide !== undefined && !validIde(action.ide))
      return send(client, { type: 'ack', id, error: '编辑器上下文无效，请重新发送。' });
    if (validPresence(action) && !closing) {
      session.presence(client, action);
      send(client, { type: 'ack', id });
      return;
    }
    // 人工回复与截止时间竞争，不能让另一个窗口的历史加载或模型更新耗尽处理时间。
    if (!closing && validAction(action) && (action.type === 'answer' || action.type === 'decide'
      || action.type === 'approvalOption' || action.type === 'elicit' || action.type === 'questionInput')) {
      void session.act(action, client).then(() => {
        broadcast();
        send(client, { type: 'ack', id });
      }, e => send(client, { type: 'ack', id, error: message(e) }));
      return;
    }
    // 账号读取可能等待远端网络，不能让它占住队列，耽误审批与中断。
    // 该操作无参数，重新构造固定请求，响应不进入全局状态广播。
    if (action?.type === 'usage' && !closing) {
      void session.query({ type: 'usage' }).then(answer => send(client, { type: 'ack', id, answer }),
        () => send(client, { type: 'ack', id, error: '暂时无法查询用量' }));
      return;
    }
    // 老版 CLI 可能需要翻页查找提交时刻。目录查询只读取服务器元数据，
    // 不可占用操作队列，否则浏览大工程时会阻塞审批与中断。
    if (!closing && validQuery(action)) {
      void session.query(action, client).then(answer => send(client, { type: 'ack', id, answer }),
        e => send(client, { type: 'ack', id, error: message(e) }));
      return;
    }
    // 多个窗口共用队列。第一个 send 的 turn/start 响应到达后，第二个才能检查忙闲状态。
    queue = queue.then(async () => {
      if (closing) return;
      try {
        if (action?.type === 'workspace') {
          session.updateWorkspace(action.workspace, client);
          broadcast();
          send(client, { type: 'ack', id });
          return;
        }
        if (!validAction(action)) throw new Error('操作参数无效');
        await session.act(action, client);
        broadcast();
        send(client, { type: 'ack', id });
        if (action.type === 'stop') shutdown();
      } catch (e) {
        broadcast();
        send(client, { type: 'ack', id, error: message(e) });
      }
    });
  });
});

function shutdown(reason?: string) {
  if (closing) return;
  closing = true;
  if (reason) {
    console.error(reason);
    process.exitCode = 1;
  }
  if (!session) { server.close(); return; }
  session.state.notice = reason || '常驻服务已停止';
  session.state.ready = false;
  broadcast();
  server.close();
  for (const client of clients) client.end();
  rpc.close();
}

process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());
process.on('SIGHUP', () => { /* SSH 终端断开不代表用户要求停止任务。 */ });
server.on('error', e => {
  // 并发冷启动时另一窗口已取得管道监听权。本进程尚未启动任何任务，可以直接退出。
  if (!session) {
    if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') console.error(e.message);
    process.exitCode = 1;
  } else shutdown(e.message);
});
if (!windows) rmSync(paths.socket, { force: true });
server.listen(paths.socket, () => {
  // 先拿到独占监听权再创建 App Server。避免同时打开两个编辑器时短暂运行两份 Codex。
  rpc = new AppServer(executable, paths.cwd, (method, params, id) => {
    session.event(method, params, id);
    schedule(id === undefined && /\/(delta|outputDelta)$/.test(method) ? params.threadId : undefined);
  }, reason => {
    if (!closing) shutdown(reason);
  }, process.argv[4] === '--analytics-default-enabled');
  session = new Session(rpc, paths.cwd, paths.index, rpc.pid, schedule, paths.workspace, paths.workspaceIndexes);
  const historyTimer = setInterval(() => {
    if (!closing && clients.size && session.state.ready) void session.pollHistory(enqueueRecovery);
  }, 1200);
  historyTimer.unref();
  const cliTimer = follow && setInterval(() => {
    if (clients.size && checkCli()) broadcast();
  }, 5000).unref();
  server.once('close', () => { clearInterval(historyTimer); if (cliTimer) clearInterval(cliTimer); });
  queue = rpc.initialize().then(version => {
    cli.version = version;
    return session.restore();
  }).then(() => broadcast()).catch(e => shutdown(message(e)));
});
