import { createHash, randomBytes } from 'node:crypto';
import { constants, linkSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { directory, resolveWorkspace, type WorkspaceScope } from './workspace';

/** 目录按真实路径共享。VS Code 工作区按工作区标识共享，添加或移除根目录不会改变服务地址。 */
export function projectPaths(folder: string, home = homedir(), shared = false, create = true, scope?: WorkspaceScope) {
  const windows = process.platform === 'win32';
  const workspace = scope && (create ? resolveWorkspace(scope) : scope);
  const cwd = workspace?.roots[0] ?? directory(folder);
  // 模式之间的套接字和锁按原位置查找，切换时从最近更新的索引恢复，运行中的服务优先。
  const defaultHome = join(home, '.codex');
  const store = resolve(process.env.CODEX_HOME || defaultHome);
  // 默认目录沿用原来的路径摘要。显式切换账号存储时，即使仍在同一个仓库也必须隔离。
  const identity = workspace ? JSON.stringify([workspace.id, shared, store])
    : !shared && store === defaultHome ? cwd : JSON.stringify([cwd, shared, store]);
  const key = createHash('sha256').update(windows ? identity.toLowerCase() : identity).digest('hex').slice(0, 24);
  const root = join(home, '.remote-codex');
  const dir = join(root, key);
  if (create) ensurePrivate(root, dir);
  const account = createHash('sha256').update(windows ? store.toLowerCase() : store).digest('hex').slice(0, 24);
  const workspaceIndexes = join(root, 'workspaces-' + account);
  if (create && workspace) ensurePrivate(workspaceIndexes);
  // Windows 使用本机命名管道。管道名包含用户目录摘要，不把所在工程的明文路径放进名字。
  const owner = createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0, 16);
  let socket = windows ? '\\\\.\\pipe\\remote-codex-' + owner + '-' + key : join(dir, 'agent.sock');
  // macOS 的 sockaddr_un.sun_path 只有 104 字节，须为结尾的 NUL 留一个字节。
  if (process.platform === 'darwin' && Buffer.byteLength(socket) > 103) {
    const short = join('/tmp', 'remote-codex-' + process.getuid!() + '-' + owner);
    if (create) ensurePrivate(short);
    socket = join(short, key + '.sock');
  }
  if (!windows && Buffer.byteLength(socket) > 107) throw new Error('用户目录过长，超出 Linux 套接字路径上限');
  // 两种模式使用同一份工作区会话归属索引，写入由同一个服务锁串行化。
  const index = workspace ? join(workspaceIndexes, workspace.id.slice('workspace:'.length) + '.json') : join(dir, 'threads.json');
  return { key, cwd, dir, socket, shared, workspace, workspaceIndexes, index, lock: join(dir, 'lock'),
    log: join(dir, 'startup.log') };
}
export type Paths = ReturnType<typeof projectPaths>;

/** macOS 没有系统自带的 flock 命令。Darwin 的 open(2) 可以原子地打开并独占锁定文件。
 * 锁随描述符关闭或进程退出释放，即使服务异常退出也不需要清理锁文件。
 */
export function tryMacLock(file: string) {
  if (process.platform !== 'darwin') throw new Error('O_EXLOCK 仅适用于 macOS');
  const O_EXLOCK = 0x20; // Darwin <sys/fcntl.h>，Node 的 fs.constants 未导出此标志。
  try {
    return openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_EXLOCK, 0o600);
  } catch (e) {
    if (['EAGAIN', 'EWOULDBLOCK'].includes((e as NodeJS.ErrnoException).code!)) return;
    throw e;
  }
}

export function ensurePrivate(...folders: string[]) {
  for (const path of folders) {
    mkdirSync(path, { mode: 0o700, recursive: true });
    const st = lstatSync(path);
    if (!st.isDirectory() || (process.platform !== 'win32' && (st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0)))
      throw new Error(`请确认 ${path} 是当前用户拥有的私有目录，权限应为 700。`);
  }
}

/** 同一用户配置目录下的客户端共享管道凭证，不随状态广播，也不放在命令行。
 * 用已完整写好的临时文件建立硬链接，同时冷启动时只有第一个写入者能成功。
 */
export function pipeToken(dir: string) {
  const file = join(dir, 'pipe-token');
  const read = () => {
    const token = readFileSync(file, 'utf8');
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('本机常驻服务的管道凭证损坏');
    return token;
  };
  try { return read(); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const tmp = file + '.' + randomBytes(8).toString('hex');
  try {
    writeFileSync(tmp, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
    linkSync(tmp, file);
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  finally { rmSync(tmp, { force: true }); }
  return read();
}
