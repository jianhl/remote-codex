import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { parseAddress } from './addresses';
import { portCommand, type Target } from './target';

// 远程窗口的扩展运行在 SSH 或 WSL 主机上，浏览器运行在本机。用 VS Code 把回环监听端口带回本机。
export interface EditorPorts {
  resolve(port: number): Promise<string>;
  close(port: number): Promise<void>;
}

interface Forward {
  server: Server;
  clients: Set<Socket>;
  ready: Promise<number>;
  opening?: Promise<string>;
  local?: string;
}

function destination(target: Target, url: URL) {
  if (!parseAddress(url.href)) throw new Error('仅支持目标为 IP 或 localhost 的 HTTP 和 HTTPS 地址。');
  const host = ['localhost', '0.0.0.0'].includes(url.hostname) ? '127.0.0.1' : url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const key = JSON.stringify([target.kind, target.host, target.settings.sshConfig, target.distribution, host, port]);
  return { host, port, key };
}

// 只中转 TCP 字节，不解析 HTTP、不终止 TLS。目标在建立监听时固定，不能由浏览器改写。
function bridge(socket: Socket, target: Target, host: string, port: number, failed: () => void) {
  socket.on('error', () => socket.destroy());
  const fail = () => { if (!socket.destroyed) { socket.destroy(); failed(); } };
  if (target.kind === 'native') {
    const upstream = createConnection({ host, port });
    socket.once('close', () => upstream.destroy());
    upstream.on('error', fail);
    upstream.setTimeout(12000, () => upstream.destroy(new Error('连接超时')));
    upstream.once('connect', () => upstream.setTimeout(0));
    socket.pipe(upstream).pipe(socket);
    return;
  }
  const { file, args } = portCommand(target, host, port);
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  socket.once('close', () => { if (child.exitCode === null) child.kill(); });
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.once('exit', code => { if (code) fail(); });
  socket.pipe(child.stdin);
  child.stdout.pipe(socket);
}

export class PortForwards {
  private readonly entries = new Map<string, Forward>();

  constructor(private editor?: EditorPorts, private warn: (message: string) => void = () => {}) {}

  local(target: Target, url: URL) {
    return this.entries.get(destination(target, url).key)?.local;
  }

  private listen(target: Target, host: string, port: number) {
    const clients = new Set<Socket>();
    let warned = false;
    const failed = () => {
      if (!warned) this.warn('转发连接失败，请确认执行端能访问 ' + host + ':' + port + '，且允许端口转发。');
      warned = true;
    };
    const server = createServer(socket => {
      clients.add(socket);
      socket.once('close', () => clients.delete(socket));
      try { bridge(socket, target, host, port, failed); }
      catch { socket.destroy(); failed(); }
    });
    server.maxConnections = 64;
    const ready = once(server, 'listening').then(() => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('转发端口已关闭。');
      return address.port;
    });
    server.on('error', failed);
    server.listen(0, '127.0.0.1');
    return { server, clients, ready };
  }

  async forward(target: Target, url: URL) {
    const { host, port, key } = destination(target, url);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = this.listen(target, host, port);
      this.entries.set(key, entry);
    }
    // 同时点击只分配一次。每次重新打开都让 VS Code 核对隧道，用户可能在「端口」面板中关闭了它。
    const current = entry;
    const opening = current.opening ??= current.ready.then(p =>
      this.editor ? this.editor.resolve(p) : '127.0.0.1:' + p);
    try {
      const local = await opening;
      if (this.entries.get(key) !== current) throw new Error('转发端口已关闭。');
      current.local = local;
      return url.protocol + '//' + local + url.href.slice(url.origin.length);
    } catch (error) {
      if (this.entries.get(key) === current && !current.local) this.stop(key, current);
      throw error;
    } finally {
      if (current.opening === opening) current.opening = undefined;
    }
  }

  private stop(key: string, entry: Forward) {
    this.entries.delete(key);
    // listen 在下一轮事件循环才完成，扩展也可能在此之前关闭。
    if (entry.server.listening) entry.server.close();
    else entry.server.once('listening', () => entry.server.close());
    for (const client of entry.clients) client.destroy();
  }

  private async release(key: string, entry: Forward) {
    this.stop(key, entry);
    if (this.editor) {
      await entry.opening?.catch(() => {});
      await this.editor.close(await entry.ready);
    }
  }

  async remove(target: Target, url: URL) {
    const { key } = destination(target, url);
    const entry = this.entries.get(key);
    if (entry) await this.release(key, entry);
  }

  dispose() {
    for (const [key, entry] of this.entries) void this.release(key, entry).catch(() => {});
  }
}
