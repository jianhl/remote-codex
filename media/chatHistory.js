// 历史菜单只管理本视图的标题页。工程浏览器的只读预览和首页最近聊天各有独立请求。
export function setupChatHistory({ send, conversations, makeRow, open, visiting }) {
  const byId = id => document.getElementById(id);
  const menu = byId('quick');
  const trigger = byId('history');
  const tabs = [byId('quickCurrent'), byId('quickAll')];
  const search = byId('quickSearch');
  const scroll = byId('quickScroll');
  const list = byId('quickList');
  const clear = byId('clearQuick');
  const status = byId('quickStatus');
  const more = byId('quickMore');
  let origin = trigger;
  let all = false;
  let requestId = 0;
  let cursor = null;
  let loading = false;
  let error = '';
  let rows = new Map();
  const visited = new Set();

  function close() {
    if (menu.hidden) return;
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    requestId++;
    rows.clear();
    list.replaceChildren();
  }

  function read() {
    if (loading || menu.hidden) return;
    loading = true;
    error = '';
    send({ type: 'browse', all, cursor, requestId: ++requestId });
    feedback();
  }

  function feedback() {
    const empty = !list.childElementCount;
    status.textContent = error || (loading ? '正在读取历史记录…' : empty && !cursor
      ? search.value.trim() ? '没有匹配的聊天' : '暂无聊天记录' : '');
    status.hidden = !status.textContent;
    more.hidden = loading || !error && !cursor;
    more.textContent = error ? '重试' : '加载更多';
    list.setAttribute('aria-busy', String(loading));
  }

  function nextPage() {
    if (cursor && !loading && !error && !menu.hidden &&
        scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 40) read();
  }

  function render() {
    if (menu.hidden) return;
    const needle = search.value.trim().toLowerCase();
    const focus = list.contains(document.activeElement) && document.activeElement.dataset.id;
    const top = scroll.scrollTop;
    const fragment = document.createDocumentFragment();
    let restore;
    const { live, items } = conversations(rows, all);
    const sorted = items.sort((a, b) => (b.updated || 0) - (a.updated || 0) || b.id.localeCompare(a.id));
    for (const row of sorted) {
      if (needle && ![row.title, row.id, row.projectName, row.project].some(s => s?.toLowerCase().includes(needle))) continue;
      const button = makeRow(row, live.get(row.id), () => {
        close();
        open(row);
      });
      button.dataset.id = row.id;
      if (focus === row.id) restore = button;
      fragment.append(button);
    }
    list.replaceChildren(fragment);
    feedback();
    scroll.scrollTop = top;
    if (focus) (restore ?? search).focus({ preventScroll: true });
    // 搜索命中较少或面板变高时，也能继续读取下一页。
    requestAnimationFrame(nextPage);
  }

  function select(index) {
    all = index === 1;
    for (const [i, tab] of tabs.entries()) {
      tab.tabIndex = i === index ? 0 : -1;
      tab.setAttribute('aria-selected', String(i === index));
    }
    byId('quickPanel').setAttribute('aria-labelledby', tabs[index].id);
    rows = new Map();
    cursor = null;
    visited.clear();
    loading = false;
    scroll.scrollTop = 0;
    read();
    render();
  }

  function toggle(event) {
    if (!menu.hidden) return close();
    origin = event.currentTarget;
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    search.value = '';
    clear.hidden = true;
    select(origin === trigger || !visiting() ? 0 : 1);
    search.focus();
  }

  function receive(data) {
    if (menu.hidden || data.requestId !== requestId || data.all !== all || !loading) return;
    loading = false;
    if (data.error) {
      error = data.error;
    } else {
      if (cursor) visited.add(cursor);
      cursor = visited.has(data.next) ? null : data.next;
      for (const row of data.rows) {
        const seen = rows.get(row.id);
        if (!seen || seen.updated < row.updated) rows.set(row.id, row);
      }
    }
    render();
  }

  trigger.onclick = byId('activeChats').onclick = toggle;
  tabs.forEach((tab, index) => {
    tab.onclick = () => {
      if (all !== (index === 1)) select(index);
      search.focus();
    };
    tab.onkeydown = event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index;
      if (next !== index) select(next);
      tabs[next].focus();
    };
  });
  search.oninput = () => {
    clear.hidden = !search.value;
    scroll.scrollTop = 0;
    render();
  };
  clear.onclick = () => { search.value = ''; search.oninput(); search.focus(); };
  more.onclick = read;
  scroll.onscroll = nextPage;
  new ResizeObserver(nextPage).observe(scroll);
  menu.onkeydown = event => {
    if (event.isComposing || event.target.closest('#quickTabs')) return;
    const row = event.target.closest('.recent');
    if (event.key === 'Enter' && event.target === search) {
      event.preventDefault();
      list.firstElementChild?.click();
    } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      const next = event.key === 'ArrowDown' ? row ? row.nextElementSibling : list.firstElementChild
        : row ? row.previousElementSibling ?? search : list.lastElementChild;
      next?.focus();
    }
  };
  document.addEventListener('click', e => {
    if (!e.target.closest('#history,#quick,#activeChats')) close();
  });
  document.addEventListener('keydown', e => {
    if (!menu.hidden && e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      close();
      origin.focus();
    }
  });
  return { close, render, receive };
}
