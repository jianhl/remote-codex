import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest, type Archive, type ArchiveTurn } from './chatArchive';
import { imageType } from './images';
import type { ImageQuery } from './itemImages';
import { ensurePrivate } from './paths';
import type { Rpc } from './rpc';

const root = (home: string) => join(home, 'chat-archives');
const directory = (home: string, threadId: string) => join(root(home), digest(threadId));
const turnFile = (turnId: string) => digest(turnId) + '.json';

/** Codex 只接收对话。按重新分配的轮次 ID 存放只读执行记录，后续新增的轮次仍从 Codex 读取。 */
export async function stageArchive(home: string, archive: Archive) {
  ensurePrivate(root(home));
  const temp = await mkdtemp(join(root(home), 'import-'));
  const discard = () => rm(temp, { recursive: true, force: true });
  try {
    const options = { mode: 0o600, flag: 'wx' };
    for (const turn of archive.turns)
      await writeFile(join(temp, turnFile(turn.id)), JSON.stringify(turn), options);
    for (const [id, data] of archive.images)
      await writeFile(join(temp, id), data, options);
    return { discard, commit: (threadId: string) => rename(temp, directory(home, threadId)) };
  } catch (error) {
    await discard();
    throw error;
  }
}

export async function removeArchive(rpc: Rpc, threadId: string) {
  if (rpc.codexHome) await rm(directory(rpc.codexHome, threadId), { recursive: true, force: true });
}

export async function storedTurn(rpc: Rpc, threadId: string, turnId: string): Promise<ArchiveTurn | undefined> {
  if (!rpc.codexHome) return;
  try {
    const path = join(directory(rpc.codexHome, threadId), turnFile(turnId));
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function storedBytes(rpc: Rpc, threadId: string, id: string) {
  if (!rpc.codexHome || !/^[0-9a-f]{64}$/.test(id)) throw new Error('聊天图片引用无效。');
  const bytes = await readFile(join(directory(rpc.codexHome, threadId), id));
  if (digest(bytes) !== id) throw new Error('聊天图片已损坏。');
  return bytes;
}

export async function storedImage(rpc: Rpc, query: ImageQuery, turn: ArchiveTurn) {
  const e = turn.entries.find(e => e.id === query.entryId);
  const id = (query.markdown ? e?.markdownAssets : e?.assets)?.[query.index];
  // 即使导出时缺图，也不能在导入电脑读取同名路径。
  if (!id) throw new Error('导出文件未包含此图片。');
  const bytes = await storedBytes(rpc, query.threadId, id);
  return { type: 'image' as const, mime: imageType(bytes), base64: bytes.toString('base64') };
}
