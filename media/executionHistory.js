import { HistoryPages } from '../src/turnHistory.ts';

export function executionHistory(send, redraw) {
  let state;
  let key;
  let sequence = 0;
  let pages;
  let turnPage;
  const entryPages = new Map();

  function update(next, project) {
    const nextKey = next?.ready && next.threadId ? JSON.stringify([project, next.threadId, next.pid]) : undefined;
    if (key !== nextKey) {
      key = nextKey;
      pages = undefined;
      turnPage = undefined;
      entryPages.clear();
    } else if (pages) pages.advance(state.tasks, next.tasks);
    state = next;
  }

  function request(type, page, params) {
    if (page.pending || page.next === null) return;
    const cursor = page.next ?? params.cursor ?? null;
    pages ??= new HistoryPages(state.threadId);
    if (params.turnId) pages.track(params.turnId);
    page.pending = ++sequence;
    page.error = '';
    page.cursor = cursor;
    send({ type, ...params, cursor, threadId: state.threadId, requestId: page.pending });
    // 展开时正在构造 DOM，不在渲染中递归重绘。整轮取完后只重绘一次。
    if (type === 'turnHistory') redraw();
  }

  function loadTurns() {
    if (!state?.ready || !state.earlierTurns || !state.supportsHistoryPages) return;
    turnPage ??= { seen: new Set() };
    request('turnHistory', turnPage, { cursor: state.historyCursor });
  }

  function loadEntries(task) {
    if (!state?.ready || !state.supportsHistoryPages || !task.earlierEntries) return;
    let page = entryPages.get(task.id);
    if (!page) {
      page = { seen: new Set() };
      entryPages.set(task.id, page);
    }
    request('entryHistory', page, { turnId: task.id, before: task.entries[0]?.id });
  }

  function receive(data) {
    if (data.threadId !== state?.threadId) return;
    const page = data.type === 'turnHistory' ? turnPage : entryPages.get(data.turnId);
    if (!page?.pending || data.requestId !== page.pending) return;
    page.pending = undefined;
    if (data.error) {
      page.error = data.error;
      redraw();
      return;
    }
    if (page.cursor) page.seen.add(page.cursor);
    page.next = data.next && !page.seen.has(data.next) ? data.next : null;
    const added = pages.add(data, state.tasks);
    if (page.next && data.type === 'entryHistory')
      return request('entryHistory', page, { turnId: data.turnId });
    if (page.next && !added) return loadTurns();
    if (data.next && !page.next && data.type === 'entryHistory') {
      page.error = '执行记录分页重复，请重新读取。';
      page.next = undefined;
      page.seen.clear();
    }
    redraw();
  }

  return {
    update, receive, loadTurns, loadEntries,
    tasks: current => pages?.tasks(current) ?? current,
    turnPage: () => turnPage,
    entryPage: id => entryPages.get(id),
  };
}
