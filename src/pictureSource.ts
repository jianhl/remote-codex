import { createMarkdown } from './markdown';
import type { Query, State } from './protocol';
import { sameProject } from './workspace';

const parse = createMarkdown();
type Page = Pick<State, 'threadId' | 'cwd' | 'tasks' | 'workspace'>;

function pictureEntry(state: State, preview: Page | undefined, request: Record<string, unknown>) {
  const page = request.preview === true ? preview : state;
  if (!page || !page.threadId || page.threadId !== request.threadId) throw new Error('会话已切换');
  if (!sameProject(page, state)) throw new Error('请在所属工程查看图片');
  const turn = page.tasks.find(t => t.id === request.turnId);
  const entry = turn?.entries.find(e => e.id === request.entryId);
  const index = request.index;
  if (!turn || !entry || typeof index !== 'number' ||
    !Number.isSafeInteger(index) || index < 0) throw new Error('图片引用无效');
  return { page, turn, entry, index };
}

/** 网页只能指向宿主确实展示过的一条记录。路径和图片类型由宿主核对。 */
export function pictureSource(state: State, preview: Page | undefined, request: Record<string, unknown>) {
  const { entry, index } = pictureEntry(state, preview, request);
  if (!['assistant', 'plan'].includes(entry.kind)) throw new Error('图片引用无效');
  const image = parse(entry.text).pictures[index];
  if (!image?.source || image.source.length > 8192) throw new Error('找不到图片引用');
  return image.source;
}

export function itemPictureQuery(state: State, preview: Page | undefined, request: Record<string, unknown>): Extract<Query, { type: 'image' | 'entryImage' }> {
  const { page, turn, entry, index } = pictureEntry(state, preview, request);
  const image = entry.pictures?.[index];
  if (!image) throw new Error('找不到图片引用');
  if (image.source)
    return { type: 'image', source: image.source, cwd: page.cwd, project: state.workspace?.id };
  return { type: 'entryImage', threadId: page.threadId!, turnId: turn.id, entryId: entry.id, index };
}
