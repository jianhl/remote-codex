import { execFile, spawn } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { pipeToken, tryMacLock, type Paths } from './paths';
import { cliIdentity, type CodexSelection } from './executable';
import { idleForUpgrade, needsServiceUpgrade, type Action, type Answer, type Packet, type Presence, type Query, type State, type WorkspaceUpdate } from './protocol';

interface Waiting {
  resolve(answer?: Answer): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout;
}

/** 宿主端只管理客户端连接。dispose 不会向服务发送任何停止或中断消息。 */
export class Client {
  private sequence = 0;
  private readonly waiting = new Map<number, Waiting>();
  // Unix 套接字、Windows 管道与 WSL/SSH 子进程均传送相同的逐行消息。
  constructor(input: Readable, private output: Writable, private close: () => void,
    onState: (state: State) => void, onClose: () => void) {
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', line => {
      let packet: Packet;
      try { packet = JSON.parse(line); }
      catch { close(); return; }
      if (packet.type === 'state') return onState(packet.state);
      const p = this.waiting.get(packet.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.waiting.delete(packet.id);
      if (packet.error) p.reject(new Error(packet.error));
      else p.resolve(packet.answer);
    });
    lines.on('error', close);
    input.on('error', close);
    this.output.on('error', close);
    input.once('close', () => {
      for (const p of this.waiting.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('连接已断开，操作结果未知，请重连后检查。'));
      }
      this.waiting.clear();
      onClose();
    });
  }

  static async connect(paths: Paths, onState: (s: State) => void, onClose: () => void,
    start?: Start, upgradePid?: number): Promise<Client> {
    // 优先加入已运行的服务，即使旧版扩展所在目录或它当时的 Codex 路径已被更新。
    const socket = await projectSocket(paths, start, upgradePid);
    return this.handshake(socket, onState, onClose, 10000);
  }

  /** 仅读取已运行服务的首份快照。历史列表对无响应的工程使用较短超时。 */
  static async readState(paths: Paths) {
    const socket = await projectSocket(paths);
    try {
      let state: State | undefined;
      await this.handshake(socket, value => { state = value; }, () => {}, 1000);
      return state;
    } finally { socket.destroy(); }
  }

  private static handshake(socket: Socket, onState: (s: State) => void, onClose: () => void, timeoutMs: number) {
    // 管道能连接不代表服务还能处理消息。首份快照在 CLI 初始化之前就会发出，
    // 超时仅释放本连接，不能因为失去响应就终止后台或重发任务。
    return new Promise<Client>((resolve, reject) => {
      let received = false;
      const timer = setTimeout(() => {
        reject(new Error('常驻服务未返回状态，请检查执行主机并重新连接。'));
        socket.destroy();
      }, timeoutMs);
      const client = new Client(socket, socket, () => socket.destroy(), state => {
        if (!received) {
          received = true;
          clearTimeout(timer);
          resolve(client);
        }
        onState(state);
      }, () => {
        clearTimeout(timer);
        if (received) onClose();
        else reject(new Error('常驻服务在返回状态前断开，请重新连接。'));
      });
    });
  }

  send(action: Action | Query | Presence | WorkspaceUpdate): Promise<Answer | undefined> {
    if (!this.output.writable) return Promise.reject(new Error('服务尚未连接'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('等待服务响应超时，请先检查任务状态。'));
      }, action.type === 'exportArchive' ? 600000 : 100000);
      this.waiting.set(id, { resolve, reject, timer });
      this.output.write(JSON.stringify({ id, action }) + '\n');
    });
  }
  dispose() { this.close(); }
}

export type Start = () => CodexSelection & { agentFile: string; analytics?: boolean };
const execute = promisify(execFile);

/** 更新扩展不会替换常驻的 Node 进程。只允许执行端对已确认的那一个旧进程请求正常退出。
 *  使用同一条连接重新读取快照并提交 stop，旧服务在自己的操作队列中还会再次检查任务和审批。
 *  绝不按 PID 杀进程，也不重发原来的消息。另一个窗口已经升级或刚刚提交任务时继续加入即可。
 */
async function retireLegacy(socket: Socket, paths: Paths, start: Start, expected: number, mapped: boolean) {
  let control!: Client;
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
  const timer = setTimeout(() => socket.destroy(), 5000);
  try {
    const s = await new Promise<State | undefined>(resolve => {
      control = new Client(socket, socket, () => socket.destroy(), resolve, () => resolve(undefined));
    });
    if (!s?.isolated || (paths.workspace ? s.workspace?.id !== paths.workspace.id : s.cwd !== paths.cwd) ||
      !needsServiceUpgrade(s, mapped) || !idleForUpgrade(s) || s.pid !== expected) return;
    // CLI 已被移动、路径失效或中转端漏装 agent 时保留原进程，仍可用旧功能。
    const next = start();
    // 不允许另一个窗口用过期的路径或不同的固定版本接管这次 CLI 更新。
    if (s.cli?.update && cliIdentity(next.executable) !== s.cli.update) return;
    accessSync(next.executable, constants.X_OK);
    accessSync(next.agentFile, constants.R_OK);
    if (!statSync(next.executable).isFile() || !statSync(next.agentFile).isFile())
      throw new Error('缺少可用的 Codex 或常驻服务程序。');
    try {
      await control.send({ type: 'stop' });
      await closed;
    } catch {
      // 并发升级会先断开旧连接，抢先开始的任务则会使 stop 被拒绝。两种情况都重新探测，不强制退出。
    }
  } finally {
    clearTimeout(timer);
    control.dispose();
  }
}

export async function projectSocket(paths: Paths, start?: Start, upgradePid?: number, mapped = false) {
  const dial = (address: string) => new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(address);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      if (process.platform === 'win32') {
        try { socket.write(pipeToken(paths.dir) + '\n'); }
        catch (e) { socket.destroy(); reject(e); return; }
      }
      resolve(socket);
    });
  });
  const absent = (error: unknown) => ['ECONNREFUSED', 'ENOENT'].includes((error as NodeJS.ErrnoException).code!);
  if (start && upgradePid) {
    const old = await dial(paths.socket).catch(e => { if (!absent(e)) throw e; });
    if (old) await retireLegacy(old, paths, start, upgradePid, mapped);
  }
  try { return await dial(paths.socket); }
  catch (e) {
    if (!start || !absent(e)) throw e;
  }
  if (process.platform === 'linux' || process.platform === 'darwin') {
    // 升级或自动回收时旧进程先关闭套接字，后释放工程锁。只在当前连接里等待。
    // 若另一个窗口先取得锁，直接加入它，避免它以后正常退出时又启动一份常驻进程。
    const lock = paths.lock;
    for (let n = 0; n < 50; n++) {
      if (process.platform === 'darwin') {
        const fd = tryMacLock(lock);
        if (fd !== undefined) { closeSync(fd); break; }
      } else {
        try { await execute('/usr/bin/flock', ['-n', lock, '/bin/true']); break; }
        catch (e) { if ((e as { code?: number }).code !== 1) throw e; }
      }
      await delay(80);
      try { return await dial(paths.socket); }
      catch (e) { if (!absent(e)) throw e; }
    }
  }
  let failure: Error | undefined;
  let startError: Error | undefined;
  try { await launch(paths, start(), e => { failure = e; }); }
  catch (e) {
    // WSL 和 SSH 同时冷启动时，只有另一个入口的环境可能找得到 CLI。
    // 沿用启动失败时的短暂等待，只加入本工程，不再尝试启动。
    if (process.platform !== 'linux' || !(e instanceof Error)) throw e;
    startError = e;
  }
  for (let i = 0; i < 100; i++) {
    await delay(80);
    try { return await dial(paths.socket); }
    catch (e) {
      if (startError && !absent(e)) throw e;
      // 另一窗口可能抢先拿到文件锁。此时本进程启动失败是正常的，继续等对方创建套接字。
      if ((failure || startError) && i > 10) break;
    }
  }
  if (startError) throw startError; // 本次没有创建启动日志，不能用旧日志替换错误。
  const detail = readFileSync(paths.log, 'utf8').slice(-1000);
  throw new Error('常驻服务启动失败。' + (detail || failure?.message || '等待套接字超时'));
}

function launch(paths: Paths, options: ReturnType<Start>, onError: (e: Error) => void) {
  // VS Code Remote 自带 Node，可直接运行随 VSIX 打包的常驻入口。无需在目标机器安装 npm。
  const command = [process.execPath, options.agentFile, options.executable, paths.cwd,
    options.analytics ? '--analytics-default-enabled' : '',
    paths.workspace ? JSON.stringify(paths.workspace) : '',
    ...(options.follow ? [JSON.stringify(options.follow)] : [])];
  if (process.platform === 'linux') {
    command.unshift('/usr/bin/flock', '-n', '-F', paths.lock);
  }
  return detached(paths, command, onError);
}

/** 使用独立进程组，不继承编辑器的 stdin/stdout。 */
async function detached(paths: Pick<Paths, 'dir' | 'log'>, command: string[], onError: (e: Error) => void) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' } as NodeJS.ProcessEnv;
  for (const key of Object.keys(env)) {
    if (key.startsWith('VSCODE_') || key === 'NODE_OPTIONS' || key === 'NODE_CHANNEL_FD') delete env[key];
  }
  // Ubuntu 的用户管理器可用时将进程放在单独的 scope，SSH 会话清理不会误杀它。
  // 没有用户总线的精简 Linux 主机依靠独立进程组。两者都不继承 VS Code 的管道。
  // 终端启动绕开不可用的用户总线或 scope，仍由相同的工程锁保证唯一性。
  const systemd = env.REMOTE_CODEX_TERMINAL_START !== '1' &&
    process.platform === 'linux' && env.XDG_RUNTIME_DIR && existsSync(join(env.XDG_RUNTIME_DIR, 'bus'))
    && existsSync('/usr/bin/systemd-run')
    && await execute('/usr/bin/systemctl', ['--user', 'show', '--property=Version', '--value'],
      { timeout: 1500 }).then(() => true, () => false);
  delete env.REMOTE_CODEX_TERMINAL_START;
  if (systemd) command.unshift('/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect');
  const fd = openSync(paths.log, 'w', 0o600);
  try {
    const child = spawn(command[0], command.slice(1), {
      env, cwd: paths.dir, detached: true, windowsHide: true, stdio: ['ignore', fd, fd], shell: false,
    });
    child.on('error', onError);
    child.on('exit', code => {
      if (code) onError(new Error('启动进程退出，状态码 ' + code));
    });
    child.unref();
  } finally { closeSync(fd); }
}
