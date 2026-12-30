import { createHash, randomUUID } from 'node:crypto';
import { imageType } from './images';
import { archiveLimit, validThreadName, type Entry, type Task, type FileChange } from './protocol';

export interface ArchiveEntry extends Entry {
  assets?: (string | null)[];
  markdownAssets?: (string | null)[];
}
export interface ArchiveTurn extends Task { entries: ArchiveEntry[] }
export interface Archive {
  title: string;
  turns: ArchiveTurn[];
  images: Map<string, Buffer>;
}

export const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const magic = Buffer.from('RCCHAT01');
const headerSize = magic.length + 4;
const checksumSize = 32;
const manifestLimit = 64 * 1024 * 1024;
export const tooLarge = '聊天文件超出上限（总计 256 MiB，文字记录 64 MiB），未截断保存。';

/** 固定头、UTF-8 清单、按清单顺序拼接的图片原始字节和整包 SHA-256。没有压缩或可解包的文件路径。 */
export function packArchive({ title, turns, images }: Archive) {
  const meta = Buffer.from(JSON.stringify({ title, turns, images: [...images].map(([id, data]) => [id, data.length]) }));
  let size = headerSize + meta.length + checksumSize;
  for (const data of images.values()) size += data.length;
  if (size > archiveLimit || meta.length > manifestLimit) throw new Error(tooLarge);
  const header = Buffer.alloc(headerSize);
  magic.copy(header);
  header.writeUInt32LE(meta.length, magic.length);
  const bytes = Buffer.concat([header, meta, ...images.values()], size);
  createHash('sha256').update(bytes.subarray(0, -checksumSize)).digest().copy(bytes, size - checksumSize);
  return bytes;
}

function check(test: unknown): asserts test {
  if (!test) throw new Error('聊天文件损坏或格式不受支持，请重新导出。');
}
function optionalText(value: unknown) {
  check(value == null || typeof value === 'string');
  return value ?? undefined;
}
function optionalNumber(value: unknown) {
  check(value == null || typeof value === 'number' && Number.isFinite(value));
  return value ?? undefined;
}

function change({ path, diff, kind, truncated }: FileChange): FileChange {
  check(typeof path === 'string' && typeof diff === 'string');
  check(!kind || ['add', 'delete', 'update'].includes(kind.type));
  return { path, diff, truncated: truncated === true, kind: kind && (kind.type === 'update'
    ? { type: kind.type, move_path: optionalText(kind.move_path) } : { type: kind.type }) };
}

/** 仅重建显示字段。所有标识重新分配，忽略外部提供的路径引用、权限、请求和原始 RPC。 */
function cleanTurn(turn: ArchiveTurn, images: Archive['images']): ArchiveTurn {
  check(Array.isArray(turn?.entries) && ['completed', 'interrupted', 'failed', 'inProgress', 'unconfirmed'].includes(turn.status));
  const refs = (values?: (string | null)[]) => {
    if (!values) return;
    check(Array.isArray(values) && values.every(id => id === null || images.has(id)));
    return values;
  };
  const entries = turn.entries.map((e, index): ArchiveEntry => {
    check(['user', 'assistant', 'plan', 'files', 'command', 'tool'].includes(e?.kind) && typeof e.text === 'string');
    const pictures = e.pictures?.map(({ name }) => {
      check(typeof name === 'string' && name.length <= 160);
      return { name };
    });
    check((pictures?.length ?? 0) === (e.assets?.length ?? 0));
    const questions = e.questions?.map(({ title, options }) => {
      check(typeof title === 'string' && (options == null || Array.isArray(options) && options.every(v => typeof v === 'string')));
      return { title, options };
    });
    return { id: 'archive-' + index, archived: true, kind: e.kind, text: e.text, output: optionalText(e.output),
      phase: optionalText(e.phase), status: optionalText(e.status), startedAtMs: optionalNumber(e.startedAtMs),
      cwd: optionalText(e.cwd), exitCode: optionalNumber(e.exitCode), durationMs: optionalNumber(e.durationMs),
      questions, pictures, assets: refs(e.assets), markdownAssets: refs(e.markdownAssets),
      changes: e.kind === 'files' ? e.changes?.map(change) : undefined };
  });
  const plan = turn.plan?.map(({ step, status }) => {
    check(typeof step === 'string' && typeof status === 'string');
    return { step, status };
  });
  // 导出时尚在执行的轮次没有可恢复的进程，绝不能占用新会话的 turnId。
  return { id: randomUUID(), status: turn.status === 'inProgress' ? 'unconfirmed' : turn.status, entries, plan,
    error: optionalText(turn.error), startedAt: optionalNumber(turn.startedAt), completedAt: optionalNumber(turn.completedAt),
    durationMs: optionalNumber(turn.durationMs) };
}

export function unpackArchive(bytes: Buffer): Archive {
  check(bytes.length > headerSize + checksumSize && bytes.length <= archiveLimit && bytes.subarray(0, magic.length).equals(magic));
  const payload = bytes.subarray(0, -checksumSize);
  check(digest(payload) === bytes.subarray(-checksumSize).toString('hex'));
  const length = bytes.readUInt32LE(magic.length);
  let offset = headerSize + length;
  check(length <= manifestLimit && offset <= payload.length);
  try {
    const meta = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(headerSize, offset)));
    check(validThreadName(meta?.title) && Array.isArray(meta.turns) && meta.turns.length > 0 &&
      meta.turns.length <= 100000 && Array.isArray(meta.images));
    const images = new Map<string, Buffer>();
    for (const [id, size] of meta.images) {
      check(Number.isSafeInteger(size) && size > 0 && size <= 8 * 1024 * 1024 && offset + size <= payload.length);
      const data = payload.subarray(offset, offset + size);
      check(digest(data) === id && !images.has(id));
      imageType(data);
      images.set(id, data);
      offset += size;
    }
    check(offset === payload.length);
    const turns = meta.turns.map((t: ArchiveTurn) => cleanTurn(t, images));
    return { title: meta.title.trim(), turns, images };
  } catch { throw new Error('聊天文件内容无效，请检查记录和图片是否完整。'); }
}
