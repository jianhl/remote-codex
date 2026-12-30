import { digest, packArchive, tooLarge, type ArchiveEntry, type ArchiveTurn } from './chatArchive';
import { storedBytes, storedTurn } from './archiveStore';
import { exportTitle, savedTurns } from './chatTransfer';
import { entry } from './entries';
import { outsideProjectImage, readProjectImage, readRecordedImage, type ImageReply } from './images';
import { readItemImage } from './itemImages';
import { createMarkdown } from './markdown';
import { archiveLimit, type Task } from './protocol';
import type { Rpc, ThreadResult, WireItem } from './rpc';

const parse = createMarkdown();
const activities = new Set(['mcpToolCall', 'dynamicToolCall', 'functionCallOutput', 'collabAgentToolCall',
  'subAgentActivity', 'webSearch', 'sleep', 'enteredReviewMode', 'exitedReviewMode', 'contextCompaction', 'imageGeneration']);

/** 使用工作台的展示规则，同时保留工具参数、返回值等通常未展开的执行细节。图片单独保存。 */
function archiveEntry(item: WireItem): ArchiveEntry | undefined {
  const row = entry(item);
  // 结构化变更已经包含完整补丁，不再写入审批时使用的拼接副本。
  if (row?.kind === 'files' && row.changes?.length) return { ...row, output: undefined };
  if (row?.kind === 'command') {
    const { cwd, exitCode, durationMs } = item;
    return { ...row, cwd, exitCode: exitCode ?? undefined, durationMs: durationMs ?? undefined };
  }
  if (!activities.has(item.type)) return row;
  const { type, id, status, ...details } = item;
  const output = JSON.stringify(details, function (key, value) {
    if (key === 'result' && type === 'imageGeneration' && this === details && typeof value === 'string' ||
        this?.type === 'image' && key === 'data' && typeof this.mimeType === 'string' && this.mimeType.startsWith('image/') ||
        typeof value === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(value)) return '[图片]';
    return value;
  }, 2);
  return { ...row, id, status, kind: 'tool', text: row?.text || item.tool || item.name || type, output };
}

export async function exportArchive(rpc: Rpc, thread: ThreadResult['thread'], title: string | undefined,
  roots: readonly string[], permitted: readonly string[] = [], live: Task[] = []) {
  const threadId = thread.id;
  const turns: ArchiveTurn[] = [];
  const images = new Map<string, Buffer>();
  const external = new Set<string>();
  let missing = 0, size = 0;
  function add(bytes: Buffer) {
    const id = digest(bytes);
    if (!images.has(id)) {
      size += bytes.length;
      if (size > archiveLimit) throw new Error(tooLarge);
      images.set(id, bytes);
    }
    return id;
  }
  async function capture(read: Promise<ImageReply>, source?: string) {
    const image = await read.catch(error => {
      if (source && error instanceof Error && error.message === outsideProjectImage) external.add(source);
      else missing++;
    });
    return image ? add(Buffer.from(image.base64, 'base64')) : null;
  }
  for await (const turn of savedTurns(rpc, threadId, false)) {
    const stored = await storedTurn(rpc, threadId, turn.id);
    if (stored) {
      // 再导出时只取随包导入的图片，禁止重新解释来自另一台电脑的路径。
      for (const e of stored.entries) {
        for (const id of [...e.assets ?? [], ...e.markdownAssets ?? []]) {
          if (!id) missing++;
          else if (!images.has(id)) add(await storedBytes(rpc, threadId, id));
        }
      }
      turns.push(stored);
    } else {
      const entries: ArchiveEntry[] = [];
      for (const item of turn.items ?? []) {
        const row = archiveEntry(item);
        if (!row) continue;
        row.startedAtMs = item.startedAtMs ?? undefined;
        const ref = { type: 'entryImage' as const, threadId, turnId: turn.id, entryId: item.id };
        if (row.pictures) {
          row.assets = [];
          for (const index of row.pictures.keys())
            row.assets.push(await capture(readItemImage(rpc, item, { ...ref, index }, thread.cwd, roots)));
        }
        if (row.kind === 'assistant' || row.kind === 'plan') {
          for (const { source } of parse(row.text).pictures) {
            const read = permitted.includes(source) ? readRecordedImage : readProjectImage;
            (row.markdownAssets ??= []).push(await capture(read(thread.cwd, source, roots), source));
          }
        }
        entries.push(row);
      }
      turns.push({ id: turn.id, entries, status: turn.status, error: turn.error?.message,
        startedAt: turn.startedAt, completedAt: turn.completedAt, durationMs: turn.durationMs,
        plan: live.find(t => t.id === turn.id)?.plan });
    }
    size += Buffer.byteLength(JSON.stringify(turns.at(-1)));
    if (size > archiveLimit) throw new Error(tooLarge);
  }
  if (!turns.length) throw new Error('尚无可导出的聊天记录。');
  const bytes = packArchive({ title: exportTitle(title), turns: turns.reverse(), images });
  return { bytes, missing, external: [...external] };
}
