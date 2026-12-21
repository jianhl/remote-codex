import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { inlineImage, readProjectImage } from './images';
import type { Entry, Query } from './protocol';
import type { Rpc, WireItem } from './rpc';

type ImageQuery = Extract<Query, { type: 'entryImage' }>;
type ItemImage =
  | { kind: 'file'; name: string; source: string }
  | { kind: 'inline'; name: string; data: string; mime?: string }
  | { kind: 'generated'; name: string; source?: string; data?: string };

function fileImage(path: unknown) {
  if (typeof path !== 'string' || !path || path.length > 8192 || /[\x00-\x1f]/.test(path)) return;
  let source: string;
  // 协议路径是原始文件名。保留百分号、问号和井号，读取时再统一解码。
  try { source = /^file:\/\/\//i.test(path) ? path : encodeURIComponent(path); }
  catch { return; }
  if (source.length > 8192) return;
  const name = (path.split(/[\\/]/).at(-1) || '图片').slice(0, 160);
  return { name, source };
}

function contentImages(contents: unknown, user: boolean) {
  const images: ItemImage[] = [];
  if (!Array.isArray(contents)) return images;
  for (const value of contents) {
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    if (user && item.type === 'localImage') {
      const file = fileImage(item.path);
      if (file) images.push({ kind: 'file', ...file });
    } else if (!user && item.type === 'image' && typeof item.data === 'string' && typeof item.mimeType === 'string') {
      if (/^image\/(png|jpeg|gif|webp)$/i.test(item.mimeType))
        images.push({ kind: 'inline', name: '工具图片', data: item.data, mime: item.mimeType });
    } else {
      const url = item.type === 'image' ? item.url : item.type === 'inputImage' ? item.imageUrl
        : item.type === 'input_image' ? item.image_url : undefined;
      if (typeof url === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(url))
        images.push({ kind: 'inline', name: user ? '上传图片' : '工具图片', data: url });
    }
    if (images.length === 16) break;
  }
  return images;
}

function itemImages(item: WireItem): ItemImage[] {
  switch (item.type) {
    case 'imageView': {
      const file = fileImage(item.path);
      return file ? [{ kind: 'file', ...file }] : [];
    }
    case 'imageGeneration': {
      const file = fileImage(item.savedPath);
      const data = typeof item.result === 'string' && item.result ? item.result : undefined;
      return file || data || item.status === 'completed'
        ? [{ kind: 'generated', name: file?.name ?? '生成图片', source: file?.source, data }] : [];
    }
    case 'userMessage': return contentImages(item.content, true);
    case 'mcpToolCall': return contentImages(item.result && typeof item.result === 'object' ? item.result.content : undefined, false);
    case 'dynamicToolCall': return contentImages(item.contentItems, false);
    case 'functionCallOutput': return contentImages(item.output, false);
    default: return [];
  }
}

export function pictureReferences(item: WireItem): Entry['pictures'] {
  const images = itemImages(item);
  return images.length ? images.map(image => ({
    name: image.name, ...(image.kind === 'file' && { source: image.source }),
  })) : undefined;
}

/** 根据已校验的会话和条目读取图片。大块 base64 不随任务快照广播。 */
export async function readEntryImage(rpc: Rpc, query: ImageQuery, cwd: string, roots: readonly string[]) {
  const { threadId, turnId, entryId, index } = query;
  const { data } = await rpc.request<{ data: { turnId: string; item: WireItem }[] }>('thread/items/read',
    { threadId, turnId, itemIds: [entryId], deferImages: false });
  const item = data.find(row => row.turnId === turnId && row.item.id === entryId)?.item;
  const image = item && itemImages(item)[index];
  if (!image) throw new Error('找不到图片记录，请刷新会话后重试');
  if (image.kind === 'file') return readProjectImage(cwd, image.source, roots);
  if (image.kind === 'inline') return inlineImage(image.data, image.mime);
  if (image.data) return inlineImage(image.data);
  if (image.source) {
    // Codex 生成的图片也可能保存到账号存储的 generated_images 目录。
    const generated = join(resolve(process.env.CODEX_HOME || join(homedir(), '.codex')), 'generated_images');
    return readProjectImage(cwd, image.source, [...roots, generated]);
  }
  const { result } = await rpc.request<{ result?: string }>('thread/images/read',
    { threadId, turnId, itemId: entryId, index: 0 });
  if (!result) throw new Error('生成图片尚未保存或已不可用');
  return inlineImage(result);
}
