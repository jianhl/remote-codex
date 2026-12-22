import { constants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { historyFile } from './historySync';
import type { Rpc } from './rpc';
import { pathInRoot } from './workspace';

interface View { turn: string; id: string; path: string }
interface RecordLocation extends View { offset: number; size: number; call: string; nested: boolean }
type Index = Map<string, RecordLocation>;

// 只保留最近一个会话的字节位置。按需读单张图，不把工具输出、图片或整份日志留在常驻进程中。
const indexes = new WeakMap<Rpc, { version: string; positions: Promise<Index> }>();

async function indexViews(file: FileHandle, size: number, thread: string) {
  const positions: Index = new Map();
  let pending: { call: string; nested: boolean; view?: View } | undefined;
  // 只解析较短的调用和 ImageView 事件。大行只看开头，定位后再单独核实输出中的调用 ID。
  const header = Buffer.alloc(32768);
  function line(offset: number, size: number) {
    const prefix = header.toString('utf8', 0, Math.min(size, 256));
    if (pending && prefix.includes('"type":"' + (pending.nested ? 'custom_tool_call_output' : 'function_call_output') + '"')) {
      const { view, call, nested } = pending;
      if (view && size <= 12 * 1024 * 1024) positions.set(view.id, { ...view, call, nested, offset, size });
      pending = undefined;
      return;
    }
    if (!/"type":"(?:custom_tool_call|function_call|item_completed|task_started|task_complete)"/.test(prefix)) return;
    if (size > header.length) { pending = undefined; return; }
    try {
      const { type, payload: p } = JSON.parse(header.toString('utf8', 0, size));
      if (type === 'response_item' && (p.type === 'custom_tool_call' || p.type === 'function_call')) {
        const nested = p.type === 'custom_tool_call';
        pending = p.name === (nested ? 'exec' : 'view_image') && typeof p.call_id === 'string'
          ? { call: p.call_id, nested } : undefined;
      } else if (type === 'event_msg' && (p.type === 'task_started' || p.type === 'task_complete')) {
        pending = undefined;
      } else if (pending && type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'ImageView') {
        // exec 内的查看图片有独立 ID。一次调用产生多张图时顺序未必一致，不能凭顺序猜测。
        if (pending.view || p.thread_id !== thread || typeof p.item.id !== 'string' ||
          (!pending.nested && pending.call !== p.item.id)) {
          pending = undefined;
          return;
        }
        pending.view = { id: p.item.id, turn: p.turn_id, path: fileURLToPath(p.item.path) };
      }
    } catch { pending = undefined; }
  }

  const chunk = Buffer.alloc(256 * 1024);
  let start = 0, offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
    if (!bytesRead) break;
    const data = chunk.subarray(0, bytesRead);
    for (let i = 0; i < bytesRead;) {
      const end = data.indexOf(10, i);
      const used = offset + i - start;
      if (used < header.length) data.copy(header, used, i, end < 0 ? bytesRead : end);
      if (end < 0) break;
      line(start, offset + end - start);
      i = end + 1;
      start = offset + i;
    }
    offset += bytesRead;
  }
  if (start < offset) line(start, offset - start);
  return positions;
}

/** 此版 App Server 的 imageView 条目只有路径。临时文件被清理或重用时，从原调用的结果还原。 */
export async function savedView(rpc: Rpc, threadId: string, turnId: string, entryId: string, path: string) {
  if (!rpc.codexHome) return;
  const { thread } = await rpc.request<{ thread: { id: string; path?: string } }>('thread/read', { threadId, includeTurns: false });
  if (thread.id !== threadId) return;
  const name = historyFile(rpc.codexHome, thread);
  if (!name) return;
  const root = await realpath(join(rpc.codexHome, 'sessions'));
  const actual = await realpath(name);
  if (!pathInRoot(root, actual) || !actual.endsWith('-' + threadId + '.jsonl')) return;
  const file = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || process.platform === 'linux' && await realpath('/proc/self/fd/' + file.fd) !== actual) return;
    const version = [actual, stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
    let index = indexes.get(rpc);
    if (index?.version !== version) {
      index = { version, positions: indexViews(file, Number(stat.size), threadId) };
      indexes.set(rpc, index);
    }
    const location = (await index.positions).get(entryId);
    if (!location || location.turn !== turnId || location.path !== path) return;
    const bytes = Buffer.alloc(location.size);
    const read = await file.read(bytes, 0, bytes.length, location.offset);
    if (read.bytesRead !== bytes.length) return;
    const { type, payload } = JSON.parse(bytes.toString('utf8'));
    if (type !== 'response_item' || payload.call_id !== location.call || !Array.isArray(payload.output) ||
      payload.type !== (location.nested ? 'custom_tool_call_output' : 'function_call_output')) return;
    const images = payload.output.filter((part: { type?: string }) => part?.type === 'input_image');
    const url = images.length === 1 && images[0].image_url;
    if (typeof url === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(url)) return url;
  } finally { await file.close(); }
}
