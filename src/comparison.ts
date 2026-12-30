import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { destination, type Edit } from './changes';
import type { FileChange } from './protocol';

type Side = { at: number; lines: string[] };
type Hunk = { before: Side; after: Side };
export type Pair = { before: string; after: string; note: string };
const maxSize = 2 * 1024 * 1024;

// 每行保留自己的换行符，避免把 “a” 与 “a\\n” 当成相同的文件，空文件也不多算一行。
function linesOf(text: string) {
  return text.replace(/\r\n/g, '\n').match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** 只接受逐段可核对的 unified diff。不允许模糊匹配到另一个重复的代码段。
 * 非空范围下标从 1 开始，零行范围表示插入到第 N 行之后。行号超界或计数错误均不可还原。
 */
function hunksOf(diff: string): Hunk[] {
  const lines = linesOf(diff);
  const hunks: Hunk[] = [];
  let i = 0;
  if (lines[i]?.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) i += 2;
  while (i < lines.length) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i++]);
    if (!header) return [];
    const removed = Number(header[2] ?? 1), added = Number(header[4] ?? 1);
    const before: Side = { at: Number(header[1]) - (removed ? 1 : 0), lines: [] };
    const after: Side = { at: Number(header[3]) - (added ? 1 : 0), lines: [] };
    const prior = hunks.at(-1);
    const gap = (key: keyof Hunk) => prior ? prior[key].at + prior[key].lines.length : 0;
    if (before.at < gap('before') || before.at - gap('before') !== after.at - gap('after')
      || !Number.isSafeInteger(before.at) || !Number.isSafeInteger(after.at)) return [];
    while (i < lines.length && !lines[i].startsWith('@@ ')) {
      const raw = lines[i++];
      if (![' ', '-', '+'].includes(raw[0])) return [];
      let line = raw.slice(1);
      if (lines[i]?.startsWith('\\ No newline at end of file')) {
        line = line.replace(/\n$/, '');
        i++;
      }
      if (raw[0] !== '+') before.lines.push(line);
      if (raw[0] !== '-') after.lines.push(line);
    }
    if (before.lines.length !== removed || after.lines.length !== added) return [];
    hunks.push({ before, after });
  }
  return hunks;
}

/** 已完成时从右向左反推，审批中或被拒绝时从左向右预览。全过程只操作内存字符串。 */
function transform(base: string, hunks: Hunk[], undo: boolean) {
  const lines = linesOf(base);
  const output: string[] = [];
  let offset = 0;
  for (const hunk of hunks) {
    const source = undo ? hunk.after : hunk.before;
    const target = undo ? hunk.before : hunk.after;
    if (source.at > lines.length || source.lines.some((s, i) => s !== lines[source.at + i])) return;
    output.push(lines.slice(offset, source.at).join(''), target.lines.join(''));
    offset = source.at + source.lines.length;
  }
  output.push(lines.slice(offset).join(''));
  return output.join('');
}

function inside(cwd: string, file: string) {
  const name = relative(cwd, file);
  return name && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name)
    && !(process.platform === 'win32' && name.includes(':'));
}

// null 表示确定找不到文件。无权访问、内容过大等情况仍按原有的读取限制处理。
function missingOrThrow(error: unknown) {
  if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
  throw error;
}

/** 只允许打开本工程已有的普通文件。先检查路径再访问磁盘，解析链接后再检查一次。
 * 对比和打开文件共用这道检查，打开真实文件时不受补丁大小、编码或快照长度限制。
 */
export async function workspaceFile(cwd: string, file: string) {
  const path = resolve(cwd, file);
  const denied = '只能打开当前工程内的普通文件。';
  if (!file || /[\x00-\x1f]/.test(file) || !inside(cwd, path)) throw new Error(denied);
  try {
    const actual = await realpath(path);
    if (!inside(cwd, actual) || !(await stat(actual)).isFile()) throw new Error(denied);
    return actual;
  } catch (error) { return missingOrThrow(error); }
}

/** 读取快照时还要限制 UTF-8 文本大小，并在打开后再核对文件描述符。 */
export async function workspaceText(cwd: string, file: string) {
  const actual = await workspaceFile(cwd, file);
  if (actual === null) return null;
  return readText(cwd, actual).catch(missingOrThrow);
}

async function readText(cwd: string, actual: string) {
  const windows = process.platform === 'win32';
  const handle = await open(actual, windows ? constants.O_RDONLY :
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maxSize) return;
    const linux = process.platform === 'linux';
    const current = await realpath(linux ? '/proc/self/fd/' + handle.fd : actual);
    if (!inside(cwd, current)) return;
    if (!linux) {
      // macOS 和 Windows 没有 /proc/self/fd，核对当前路径和已打开的文件是否仍然一致。
      const info = await stat(current);
      if (info.dev !== opened.dev || info.ino !== opened.ino) return;
    }
    const bytes = Buffer.alloc(opened.size + 1);
    const n = (await handle.read(bytes, 0, bytes.length, 0)).bytesRead;
    if (n !== opened.size || bytes.subarray(0, n).includes(0)) return;
    try {
      return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, n)).replace(/\r\n/g, '\n');
    } catch { return; } // 非 UTF-8 文件不返回部分解码的快照，仍可在原工程内打开。
  } finally { await handle.close(); }
}

// 本地窗口通过中转连接 WSL / SSH 时，记录里的绝对路径和后续改名都按 Linux 规则解析。
export type ReadRemote = (file: string) => Promise<string | null | undefined>;

/** 从所选编辑沿当前页的后续操作追踪文件，遇到删除或同名新建就终止。
 * 未完成的移动仍指向旧路径。删除后不能把同名新文件当成原文件使用。
 */
function traceFile(cwd: string, edits: Edit[], index: number, remote: boolean) {
  const absolute = remote ? posix.resolve : resolve;
  const edit = edits[index];
  if (edit.status === 'completed' && edit.change.kind?.type === 'delete') return;
  let file = absolute(cwd, edit.status === 'completed' ? destination(edit.change) : edit.change.path);
  const later: FileChange[] = [];
  for (const next of edits.slice(index + 1)) {
    if (next.status !== 'completed' || absolute(cwd, next.change.path) !== file) continue;
    const { change } = next;
    if (change.kind?.type === 'delete' || change.kind?.type === 'add') return;
    later.push(change);
    file = absolute(cwd, destination(change));
  }
  return { file, later };
}

export function currentFile(cwd: string, edits: Edit[], index: number, remote = false) {
  const { change, status, archived } = edits[index];
  if (archived) throw new Error('导入的文件变更仅供阅览。');
  if (status !== 'completed' && change.kind?.type === 'add') throw new Error('新增文件尚未写入工程。');
  return traceFile(cwd, edits, index, remote)?.file ?? null;
}

/** 例如同一文件经历 A→B→C，阅览第一次修改时先在内存中撤回 B→C。 */
function baseAt(base: string | undefined, later: FileChange[]) {
  for (const change of later.toReversed()) {
    if (base === undefined || change.truncated) return;
    const hunks = hunksOf(change.diff);
    if (!hunks.length && (change.diff || destination(change) === change.path)) return;
    base = transform(base, hunks, true);
  }
  return base;
}

export async function comparison(edits: Edit[], index: number, cwd?: string, readCurrent?: ReadRemote,
  remote = !!readCurrent): Promise<Pair> {
  const { change, status, archived } = edits[index];
  const kind = change.kind?.type;
  const note = status === 'completed' ? '' : '拟议修改';
  let base: string | undefined;
  // 先确认文件还在，再处理补丁。缺失时仍保留对比页，不能用历史片段填充两侧。
  if (!archived && kind === 'delete' && status === 'completed') return { before: '', after: '', note: '文件已删除' };
  if (!archived && cwd && (kind !== 'add' || status === 'completed')) {
    const trace = traceFile(cwd, edits, index, remote);
    if (!trace) return { before: '', after: '', note: '文件已删除' };
    const text = await (readCurrent ? readCurrent(trace.file) : workspaceText(cwd, trace.file)).catch(() => undefined);
    if (text === null) return { before: '', after: '', note: '文件不存在' };
    if (kind !== 'add' && kind !== 'delete') base = baseAt(text, trace.later);
  }
  if (change.truncated) throw new Error('补丁已截断或记录不完整，无法安全还原。请展开查看现有内容。');
  if (kind === 'add') return { before: '', after: change.diff, note };
  if (kind === 'delete') return { before: change.diff, after: '', note };
  const hunks = hunksOf(change.diff);
  const moveOnly = !change.diff && destination(change) !== change.path;
  if (!hunks.length && !moveOnly) throw new Error('这条记录没有可核对的差异，请展开查看原文。');
  if (base !== undefined) {
    const undo = status === 'completed';
    const other = transform(base, hunks, undo);
    if (other !== undefined) return { before: undo ? other : base, after: undo ? base : other,
      note: [note, '按工作区还原'].filter(Boolean).join(' · ') };
  }
  if (moveOnly) throw new Error('该记录只有路径变更，未找到可对比的文件正文。');
  // 缺少完整快照时只显示两边实际留存的片段，不能把猜测的空白行伪装成原始文件。
  const fragments = (key: keyof Hunk) => hunks.map(h => h[key].lines.join('')).join('\n⋯\n');
  return { before: fragments('before'), after: fragments('after'),
    note: [note, '仅变更片段'].filter(Boolean).join(' · ') };
}
