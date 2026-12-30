import { randomUUID } from 'node:crypto';
import { archiveChunk, archiveLimit, type Answer, type Query } from './protocol';
import type { Client } from './client';

type Part = Extract<Query, { type: 'archiveChunk' }>;
type Download = Extract<Answer, { type: 'exportArchive' }>;
interface Transfer { id: string; bytes: Buffer; offset: number; upload: boolean; timer?: NodeJS.Timeout }
const expired = '聊天文件传输已过期或顺序不正确，请重新操作。';

/** 每个连接只暂存一次传输。逐块确认，避免一次写满 SSH 中转或挤掉实时快照。 */
export class ArchiveTransfers {
  private pending = new WeakMap<object, Transfer>();

  clear(client: object) {
    clearTimeout(this.pending.get(client)?.timer);
    this.pending.delete(client);
  }

  private keep(client: object, part: Transfer) {
    this.clear(client);
    this.pending.set(client, part);
    part.timer = setTimeout(() => this.clear(client), 120000).unref();
  }

  offer(client: object, bytes: Buffer) {
    const id = randomUUID();
    this.keep(client, { id, bytes, offset: 0, upload: false });
    return { transfer: id, size: bytes.length };
  }

  chunk(client: object, query: Part): Answer {
    const { transfer: id, offset, size, data } = query;
    const upload = data !== undefined;
    const part = upload && offset === 0
      ? { id, bytes: Buffer.allocUnsafe(size!), offset, upload } : this.pending.get(client);
    if (!part || part.id !== id || part.offset !== offset || part.upload !== upload) throw new Error(expired);
    const end = Math.min(offset + archiveChunk, part.bytes.length);
    if (upload) {
      const block = Buffer.from(data, 'base64');
      if (size !== part.bytes.length || block.length !== end - offset) throw new Error(expired);
      block.copy(part.bytes, offset);
    }
    part.offset = end;
    if (!upload && end === part.bytes.length) this.clear(client);
    else this.keep(client, part);
    return { type: 'archiveChunk', data: upload ? undefined : part.bytes.toString('base64', offset, end) };
  }

  take(client: object, id: string) {
    const part = this.pending.get(client);
    if (!part?.upload || part.id !== id || part.offset !== part.bytes.length) throw new Error(expired);
    this.clear(client);
    return part.bytes;
  }
}

export async function downloadArchive(client: Client, { size, transfer }: Download) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > archiveLimit) throw new Error('聊天文件大小无效。');
  const bytes = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size; offset += archiveChunk) {
    const reply = await client.send({ type: 'archiveChunk', transfer, offset });
    if (reply?.type !== 'archiveChunk' || !reply.data) throw new Error(expired);
    const block = Buffer.from(reply.data, 'base64');
    if (block.length !== Math.min(archiveChunk, size - offset)) throw new Error(expired);
    block.copy(bytes, offset);
  }
  return bytes;
}

export async function uploadArchive(client: Client, bytes: Uint8Array, current = () => true) {
  const transfer = randomUUID();
  const size = bytes.length;
  if (!size || size > archiveLimit) throw new Error('聊天文件大小无效。');
  for (let offset = 0; offset < size; offset += archiveChunk) {
    if (!current()) throw new Error('工作区已切换，请重新导入。');
    const data = Buffer.from(bytes.subarray(offset, offset + archiveChunk)).toString('base64');
    const reply = await client.send({ type: 'archiveChunk', transfer, offset, size, data });
    if (reply?.type !== 'archiveChunk') throw new Error(expired);
  }
  if (!current()) throw new Error('工作区已切换，请重新导入。');
  await client.send({ type: 'importArchive', transfer });
}
