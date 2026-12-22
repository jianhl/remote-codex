import { lstat, readFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import type { Task } from './protocol';
import { pathInRoot } from './workspace';

interface StoredThread {
  id: string;
  path?: string | null;
  status?: { type: string };
}

// 文件路径只取自执行端的 thread/read。仅比较文件属性，正文仍由 App Server 读取和分页。
export function historyFile(home: string | undefined, thread: StoredThread) {
  const file = thread.path;
  if (home && file && isAbsolute(file) && pathInRoot(join(home, 'sessions'), file)
      && basename(file).endsWith('-' + thread.id + '.jsonl')) return file;
}

export async function historyStamp(file?: string) {
  if (!file) return;
  const info = await lstat(file, { bigint: true }).catch(() => undefined);
  if (info?.isFile()) return [info.ino, info.size, info.mtimeNs].join('/');
}

/** 正数为写入进程，0 表示锁已释放，undefined 表示无法核实。
 * 崩溃可能留下空锁文件，正常关闭也可能删除文件。只读取文件属性和内核的锁记录。 */
export async function writerPid(home: string | undefined, id: string, startedAt?: number) {
  if (!home || process.platform !== 'linux' || !/^[a-f0-9-]{36}$/i.test(id)) return;
  const file = join(home, 'thread-writer-locks', id + '.lock');
  const lock = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' ? null : undefined);
  if (lock === null && startedAt === undefined) return 0;
  if (!lock?.isFile()) return;
  // 之后才打开这条历史的写入者不能证明之前的轮次仍在执行。
  if (startedAt && Number(lock.birthtimeMs) >= (startedAt + 1) * 1000) return 0;
  const locks = await readFile('/proc/locks', 'utf8').catch(() => undefined);
  if (locks === undefined) return;
  // Linux 的 dev_t 将主次设备号分别分成两段。与内核给出的十六进制主次号和 inode 一起核对。
  const major = (lock.dev >> 8n & 0xfffn) | (lock.dev >> 32n & 0xfffff000n);
  const minor = (lock.dev & 0xffn) | (lock.dev >> 12n & 0xffffff00n);
  const key = [major.toString(16).padStart(2, '0'), minor.toString(16).padStart(2, '0'), lock.ino].join(':');
  for (const line of locks.split('\n')) {
    const fields = line.split(/\s+/);
    if (fields[1] === 'FLOCK' && fields[3] === 'WRITE' && fields[5] === key) {
      const pid = Number(fields[4]);
      return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
    }
  }
  return 0;
}

// 诊断只显示进程来源和编号。不要把命令行、其他会话或工作区内容发送给面板。
export async function writerNotice(pid: number | undefined, shared: boolean) {
  const waiting = shared ? '释放后会自动接续。' : '释放后可继续发送。';
  const fallback = '另一个 Codex 后台' + (pid ? '（PID ' + pid + '）' : '') + '正在使用此会话，当前显示只读历史。';
  if (!pid) return fallback + waiting;
  try {
    const status = await readFile('/proc/' + pid + '/status', 'utf8');
    const parent = /^PPid:\s+(\d+)$/m.exec(status)?.[1];
    if (parent) {
      const args = (await readFile('/proc/' + parent + '/cmdline', 'utf8')).split('\0');
      // VS Code Server 的扩展宿主是 Node，Linux 桌面版则会把 Electron 进程标题放在第一个参数里。
      const desktop = /\/code(?:-insiders)? --type=utility --utility-sub-type=node\.mojom\.NodeService\b/.test(args[0]);
      if (args.includes('--type=extensionHost') || desktop) {
        return '标准 Codex 的独立后台（PID ' + pid + '）仍占用此会话，当前显示只读历史。请等任务结束后重新加载占用它的 VS Code 窗口。' + waiting;
      }
      if (args[1]?.endsWith('/agent.cjs')) {
        return '另一个 Remote Codex 后台（PID ' + parent + '）仍占用此会话，当前显示只读历史。请等任务结束后在原工程停止独立常驻服务。' + waiting;
      }
    }
  } catch { /* 进程可能刚好退出，下一次检查会重新核对。 */ }
  return fallback + waiting;
}

export async function resolveLastTurn(home: string | undefined, thread: StoredThread, last?: Task) {
  if (!last || last.status !== 'interrupted' || last.completedAt != null || last.durationMs != null || last.error) return;
  const active = thread.status?.type === 'active' || await writerPid(home, thread.id, last.startedAt);
  if (active) last.status = 'inProgress';
  else if (active === undefined) last.status = 'unconfirmed';
}
