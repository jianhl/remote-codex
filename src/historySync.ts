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

/** 独立进程读未结束的轮次会得到 interrupted，且结束时间和耗时均为空。
 * 只对最新一轮核对活动写入者。进程崩溃会留下空锁文件，不能仅凭文件存在认定在运行。
 * 全程只读，不打开锁文件、不尝试加锁，也不调用 thread/resume。 */
export async function activeWriter(home: string | undefined, id: string, startedAt?: number) {
  if (!home || !/^[a-f0-9-]{36}$/i.test(id)) return;
  const file = join(home, 'thread-writer-locks', id + '.lock');
  const lock = await lstat(file, { bigint: true }).catch(() => undefined);
  if (!lock?.isFile()) return;
  // 之后才打开这条历史的写入者不能证明之前的轮次仍在执行。
  if (startedAt && Number(lock.birthtimeMs) >= (startedAt + 1) * 1000) return false;
  if (process.platform !== 'linux') return;
  const locks = await readFile('/proc/locks', 'utf8').catch(() => undefined);
  if (locks === undefined) return;
  // Linux 的 dev_t 将主次设备号分别分成两段。与内核给出的十六进制主次号和 inode 一起核对。
  const major = (lock.dev >> 8n & 0xfffn) | (lock.dev >> 32n & 0xfffff000n);
  const minor = (lock.dev & 0xffn) | (lock.dev >> 12n & 0xffffff00n);
  const key = [major.toString(16).padStart(2, '0'), minor.toString(16).padStart(2, '0'), lock.ino].join(':');
  return locks.split('\n').some(line => {
    const fields = line.split(/\s+/);
    return fields[1] === 'FLOCK' && fields[3] === 'WRITE' && fields[5] === key;
  });
}

export async function resolveLastTurn(home: string | undefined, thread: StoredThread, last?: Task) {
  if (!last || last.status !== 'interrupted' || last.completedAt != null || last.durationMs != null || last.error) return;
  const active = thread.status?.type === 'active' || await activeWriter(home, thread.id, last.startedAt);
  if (active) last.status = 'inProgress';
  else if (active === undefined) last.status = 'unconfirmed';
}
