import { inlineImage, readProjectImage, readRecordedImage } from './images';
import { isRemoteThread } from './history';
import { createMarkdown } from './markdown';
import { savedView } from './savedView';
import type { Entry, Query } from './protocol';
import { AppServer, type Rpc, type WireItem } from './rpc';

export type ImageQuery = Extract<Query, { type: 'entryImage' }>;
const parse = createMarkdown();
type ItemImage =
  | { kind: 'file'; name: string; source: string }
  | { kind: 'inline'; name: string; data: string; mime?: string }
  | { kind: 'saved'; name: string; source?: string; data?: string; index: number };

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
  for (const [index, value] of contents.entries()) {
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    if (user && item.type === 'localImage') {
      const file = fileImage(item.path);
      if (file) images.push({ kind: 'file', ...file });
    } else if (user && item.type === 'image' && (item.imageRef || item.fileId)) {
      images.push({ kind: 'saved', name: '上传图片', index });
    } else if (!user && item.type === 'image' && typeof item.data === 'string' && typeof item.mimeType === 'string') {
      if (/^image\/(png|jpeg|gif|webp)$/i.test(item.mimeType))
        images.push({ kind: 'inline', name: '工具图片', data: item.data, mime: item.mimeType });
    } else {
      const url = item.type === 'image' ? item.url : item.type === 'inputImage' ? item.imageUrl
        : item.type === 'input_image' ? item.image_url : undefined;
      if (typeof url === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(url))
        images.push({ kind: 'inline', name: user ? '上传图片' : '工具图片', data: url });
    }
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
        ? [{ kind: 'saved', index: 0, name: file?.name ?? '生成图片', source: file?.source, data }] : [];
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
  return images.length ? images.map(({ name }) => ({ name })) : undefined;
}

/** 旧后台仍有活动任务时，另开只读连接核对同一工程的原条目，不恢复线程或转移写入权。 */
export async function readLegacyItem(executable: string, cwd: string, query: ImageQuery, roots: readonly string[]) {
  if (query.markdown) throw new Error('仅允许查看会话内的工具图片和附件');
  const rpc = new AppServer(executable, cwd, () => {}, () => {});
  try {
    await rpc.initialize(8000);
    const { thread } = await rpc.request<{ thread: { id: string; cwd: string; source?: string; originator?: string } }>(
      'thread/read', { threadId: query.threadId, includeTurns: false }, 8000);
    if (!isRemoteThread(thread) || thread.id !== query.threadId || !roots.includes(thread.cwd))
      throw new Error('图片不属于该会话的工程');
    return await readEntryImage(rpc, query, thread.cwd, roots);
  } finally { rpc.close(); }
}

/** 根据已校验的会话和条目读取图片。大块 base64 不随任务快照广播。 */
export async function readEntryImage(rpc: Rpc, query: ImageQuery, cwd: string, roots: readonly string[] = [cwd]) {
  const { threadId, turnId, entryId } = query;
  const { data } = await rpc.request<{ data: { turnId: string; item: WireItem }[] }>('thread/items/read',
    { threadId, turnId, itemIds: [entryId], deferImages: false });
  const item = data.find(row => row.turnId === turnId && row.item.id === entryId)?.item;
  if (!item) throw new Error('找不到图片记录，请刷新会话后重试');
  return readItemImage(rpc, item, query, cwd, roots);
}

export async function readItemImage(rpc: Rpc, item: WireItem, query: ImageQuery, cwd: string, roots: readonly string[]) {
  const { threadId, turnId, entryId, index } = query;
  if (query.markdown) {
    if (!item.text || (item.type !== 'agentMessage' && item.type !== 'plan'))
      throw new Error('找不到原消息中的图片');
    const source = parse(item.text).pictures[index]?.source;
    if (!source || source !== query.markdown.source) throw new Error('图片引用已变化，请重新打开会话');
    // Markdown 是非可信文本。被动渲染不能触发对工程外文件的读取。
    return query.markdown.clicked ? readRecordedImage(cwd, source, roots) : readProjectImage(cwd, source, roots);
  }
  const image = itemImages(item)[index];
  if (!image) throw new Error('找不到图片记录，请刷新会话后重试');
  if (image.kind === 'file') {
    if (item.type === 'imageView' && item.path) {
      const saved = await savedView(rpc, threadId, turnId, entryId, item.path).catch(() => undefined);
      if (saved) return inlineImage(saved);
    }
    return readRecordedImage(cwd, image.source, roots);
  }
  if (image.kind === 'inline') return inlineImage(image.data, image.mime);
  if (image.data) return inlineImage(image.data);
  if (image.source) {
    try { return await readRecordedImage(cwd, image.source, roots); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // 生成目录可以单独清理，执行端可能仍保存着生成结果。
    }
  }
  const { result, url } = await rpc.request<{ result?: string; url?: string }>('thread/images/read',
    { threadId, turnId, itemId: entryId, index: image.index });
  if (result) return inlineImage(result);
  if (url?.startsWith('data:image/')) return inlineImage(url);
  throw new Error('图片尚未保存或已不可用');
}
