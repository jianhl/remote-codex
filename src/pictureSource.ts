import { createMarkdown } from './markdown';
import type { State } from './protocol';

const parse = createMarkdown();
type Page = Pick<State, 'threadId' | 'cwd' | 'tasks'>;

/** 网页只能指向宿主确实展示过的一条回复。不能用前端传来的文件名、工程目录或 Markdown 正文。 */
export function pictureSource(state: State, preview: Page | undefined, request: Record<string, unknown>) {
  const page = request.preview === true ? preview : state;
  if (!page || !page.threadId || page.threadId !== request.threadId) throw new Error('会话已切换');
  if (page.cwd !== state.cwd) throw new Error('请在所属工程查看图片');
  const turn = page.tasks.find(t => t.id === request.turnId);
  const entry = turn?.entries.find(e => e.id === request.entryId);
  const index = request.index;
  if (!entry || !['assistant', 'plan'].includes(entry.kind) || typeof index !== 'number' ||
    !Number.isSafeInteger(index) || index < 0) throw new Error('图片引用无效');
  const image = parse(entry.text).pictures[index];
  if (!image?.source || image.source.length > 8192) throw new Error('找不到图片引用');
  return image.source;
}
