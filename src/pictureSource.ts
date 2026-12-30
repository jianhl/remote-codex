import { posix, win32 } from 'node:path';
import { createMarkdown } from './markdown';
import type { Query, State } from './protocol';
import { sameProject } from './workspace';

const parse = createMarkdown();
type Page = Pick<State, 'threadId' | 'cwd' | 'tasks' | 'workspace'>;

function messageEntry(state: State, preview: Page | undefined, request: Record<string, unknown>, purpose: 'picture' | 'address' | 'file' = 'picture') {
  const page = request.preview === true ? preview : state;
  const kind = purpose === 'picture' ? '图片' : '链接';
  if (!page || !page.threadId || page.threadId !== request.threadId) throw new Error('会话已切换');
  if (purpose !== 'file' && !sameProject(page, state) && !(purpose === 'picture' && state.supportsRecordedImages))
    throw new Error('请在所属工程查看' + kind);
  const turn = page.tasks.find(t => t.id === request.turnId);
  const entry = turn?.entries.find(e => e.id === request.entryId);
  const index = request.index;
  if (!turn || !entry || typeof index !== 'number' ||
    !Number.isSafeInteger(index) || index < 0) throw new Error(kind + '引用无效');
  return { page, turn, entry, index };
}

/** 文件只在用户点击后交给编辑器。跨工程预览使用该页的会话目录，网页不能指定路径或行号。 */
export function messageFileSource(state: State, preview: Page | undefined, request: Record<string, unknown>, windows: boolean) {
  const { page, entry, index } = messageEntry(state, preview, request, 'file');
  const file = (entry.kind === 'assistant' || entry.kind === 'plan') && parse(entry.text).files[index];
  if (!file) throw new Error('文件链接已失效，请重新点击。');
  const drive = /^[a-z]:[\\/]/i;
  if (windows ? !drive.test(page.cwd) || file.path.startsWith('/') : !posix.isAbsolute(page.cwd) || drive.test(file.path))
    throw new Error('文件路径与会话所在的系统不匹配。');
  const path = (windows ? win32 : posix).resolve(page.cwd, file.path);
  return { path, line: file.line, column: file.column };
}

/** 只允许操作当前消息里实际展示的地址。流式更新后同一个序号可能已经指向另一处。 */
export function addressSource(state: State, preview: Page | undefined, request: Record<string, unknown>) {
  const { entry, index } = messageEntry(state, preview, request, 'address');
  if (entry.kind === 'user' || entry.kind === 'assistant' || entry.kind === 'plan') {
    const href = parse(entry.text, entry.kind === 'user').addresses[index];
    if (href && href === request.address) return new URL(href);
  }
  throw new Error('地址已更新，请重新点击链接。');
}

/** 网页只能指向宿主确实展示过的一条记录。路径和图片类型由宿主核对。 */
function markdownRef(state: State, preview: Page | undefined, request: Record<string, unknown>) {
  const ref = messageEntry(state, preview, request);
  const { entry, index } = ref;
  if (!['assistant', 'plan'].includes(entry.kind)) throw new Error('图片引用无效');
  const image = parse(entry.text).pictures[index];
  if (!image?.source || image.source.length > 8192) throw new Error('找不到图片引用');
  return { ...ref, source: image.source };
}

export function pictureSource(state: State, preview: Page | undefined, request: Record<string, unknown>) {
  return markdownRef(state, preview, request).source;
}

/** 跨工程预览和主动点击的文字链接由执行端复核原消息。普通缩略图沿用工程内的快速读取。 */
export function markdownPictureQuery(state: State, preview: Page | undefined, request: Record<string, unknown>): Extract<Query, { type: 'image' | 'entryImage' }> {
  const { page, turn, entry, index, source } = markdownRef(state, preview, request);
  const clicked = request.clicked === true;
  if (entry.archived || state.supportsRecordedImages && (clicked || !sameProject(page, state)))
    return { type: 'entryImage', threadId: page.threadId!, turnId: turn.id, entryId: entry.id, index, markdown: { source, clicked } };
  return { type: 'image', source, cwd: page.cwd, project: state.workspace?.id };
}

export function itemPictureQuery(state: State, preview: Page | undefined, request: Record<string, unknown>): Extract<Query, { type: 'image' | 'entryImage' }> {
  const { page, turn, entry, index } = messageEntry(state, preview, request);
  const image = entry.pictures?.[index];
  if (!image) throw new Error('找不到图片引用');
  // 即使旧服务快照带有文件名，也优先保留原来的会话、轮次和条目，便于按原调用恢复图片。
  if (image.source && !state.supportsEntryImages)
    return { type: 'image', source: image.source, cwd: page.cwd, project: state.workspace?.id };
  return { type: 'entryImage', threadId: page.threadId!, turnId: turn.id, entryId: entry.id, index };
}
