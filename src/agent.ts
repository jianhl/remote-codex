import { createServer, type Socket } from 'node:net';
import { rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { AppServer } from './rpc';
import { Session } from './session';
import { message, validAction, validPresence, validQuery, type Packet, type Presence } from './protocol';
import { pipeToken, projectPaths } from './paths';

// Linux 只有持有 flock 的进程可清理旧套接字。Windows 由命名管道的监听权决定唯一启动者。
const windows = process.platform === 'win32';
if (!windows) process.umask(0o077);
const [, , executable, folder] = process.argv;
const paths = projectPaths(folder, undefined, process.argv[4] === 'official');
const clients = new Set<Socket>();
// 套接字连接可能来自停服命令、测试宿主或隐藏的标签页。只有可见的工作台会获得人工处理时间。
const visible = new Map<Socket, Presence>();
let closing = false;
let timer: NodeJS.Timeout | undefined;
// 纯输出增量只需投递给查看对应线程的连接，审批、轮次和连接状态变化仍广播到整个工程。
const streaming = new Set<string>();
let allViews = false;
let queue = Promise.resolve();

const token = windows ? pipeToken(paths.dir) : undefined;
let rpc: AppServer;
let session: Session;

function send(client: Socket, packet: Packet) {
  if (client.writable) client.write(JSON.stringify(packet) + '\n');
}
function broadcast(only?: Set<string>) {
  clearTimeout(timer);
  timer = undefined;
  allViews = false;
  for (const client of clients) {
    if (only && !session.watching(client, only)) continue;
    // 休眠的客户端不能让常驻进程无限缓冲，重连会得到更新的整份快照。
    // 留出一张 8 MiB 图片的 Base64 传输空间，防止流式快照误判正常下载为客户端休眠。
    if (client.writableLength > 16 * 1024 * 1024) client.destroy();
    else send(client, { type: 'state', state: session.snapshot(client) });
  }
  streaming.clear();
}
function schedule(threadId?: string) {
  if (closing || !clients.size) return;
  if (threadId) streaming.add(threadId);
  else allViews = true;
  timer ??= setTimeout(() => broadcast(allViews ? undefined : streaming), 65);
}

const server = createServer(client => {
  client.on('error', () => client.destroy());
  client.on('close', () => {
    if (!clients.delete(client) || closing) return;
    session.detach(client);
    if (visible.delete(client)) session.approvals.presence([...visible.values()].at(-1));
    if (clients.size) broadcast();
  });
  const join = () => {
    client.setTimeout(0);
    clients.add(client);
    session.attach(client);
    broadcast();
  };
  if (windows) client.setTimeout(5000, () => client.destroy());
  else join();
  const lines = createInterface({ input: client, crlfDelay: Infinity });
  lines.on('error', () => client.destroy());
  lines.on('line', line => {
    // 允许已认证客户端附带有限大小的 PNG 草图。普通工程文件只传相对路径。
    if (line.length > (clients.has(client) ? 3600000 : 210000)) return client.destroy();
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
    if (validPresence(action) && !closing) {
      visible.delete(client);
      if (action.visible) visible.set(client, action);
      session.approvals.presence([...visible.values()].at(-1) ?? action);
      send(client, { type: 'ack', id });
      return;
    }
    // 人工回复与截止时间竞争，不能让另一个窗口的历史加载或模型更新耗尽处理时间。
    if (!closing && validAction(action) && (action.type === 'answer' || action.type === 'decide')) {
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
      void session.query(action).then(answer => send(client, { type: 'ack', id, answer }),
        e => send(client, { type: 'ack', id, error: message(e) }));
      return;
    }
    // 多个窗口共用队列。第一个 send 的 turn/start 响应到达后，第二个才能检查忙闲状态。
    queue = queue.then(async () => {
      if (closing) return;
      try {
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
  });
  session = new Session(rpc, paths.cwd, paths.index, rpc.pid, paths.shared, schedule);
  void rpc.initialize().then(() => session.restore()).then(() => broadcast()).catch(e => shutdown(message(e)));
});
