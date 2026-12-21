import { setupSketch } from './sketch.js';

const $ = id => document.getElementById(id);
const menu = $('addMenu');
const trigger = $('add');
const search = $('fileSearch');
const prompt = $('prompt');
const opened = () => menu.matches(':popover-open');

// 操作图标与缺省图标使用内置线条。插件元数据只作为文本展示，不加载外部脚本或远程图片。
const icons = {
  file: 'M6 10v7a6 6 0 0 0 12 0V7a4 4 0 0 0-8 0v9a2 2 0 0 0 4 0V8',
  folder: 'M3 19V5h7l2 3h9v11z',
  goal: 'M20.8 11a9 9 0 1 1-8-8M17 12a5 5 0 1 1-5-5M12 12l5-5m0 0V4l4-3v3h3l-4 3z',
  plan: 'M9 17c0-3-3-3-3-7a6 6 0 1 1 12 0c0 4-3 4-3 7zM10 20h4m-3 2h2M12 1v1M4 4l1 1M1 10h2m18 0h2m-4-5 1-1',
  sketch: 'M2 14C10 2 22-2 12 10S7 24 14 16s5 0 4 2 2 5 5 2',
  plugin: 'M4 4h6a3 3 0 1 1 5 0h5v6a3 3 0 1 0 0 5v5H4v-5a3 3 0 1 0 0-5z',
  app: 'M15 9a4 4 0 1 0 0 6l1-6-1 5c0 4 6 2 6-2a9 9 0 1 0-5 8',
  pages: 'M3 7l10-2 3 14-10 2z M9 5l2-3 10 3-3 12-2-1',
  'work-pets': 'M5 15Q5 5 12 3Q19 5 19 15Q19 21 12 21Q5 21 5 15z M10 12v2m4-2v2',
  'plugin-management': 'M12 10V6m0 8v4m2-6h4m-8 0H6',
  sites: 'M3 3h7v7H3zM15 3h6v5h-6zM3 15h5v6H3zM13 13h8v8h-8z',
  visualize: 'M3 5h18v14H3z M12 9v6m-3-3h6',
  back: 'M15 5l-7 7 7 7',
  next: 'M9 5l7 7-7 7',
};
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.dataset.symbol = name;
  path.setAttribute('d', icons[name] || icons.plugin);
  svg.append(path);
  return svg;
}

function node(tag, text, css) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (css) el.className = css;
  return el;
}

function place() {
  if (!opened()) return;
  const rect = $('composer').getBoundingClientRect();
  const bottom = Math.max(5, Math.min(innerHeight - rect.top + 5, innerHeight - 104));
  menu.style.left = rect.left + 'px';
  menu.style.width = rect.width + 'px';
  menu.style.bottom = bottom + 'px';
  menu.style.maxHeight = Math.min(350, Math.max(90, innerHeight - bottom - 6)) + 'px';
}

function label(a) {
  if (a.type === 'sketch') return '草图';
  if (a.type === 'attachment') return a.label;
  return a.name || a.path.split('/').pop() || a.root?.split(/[\\/]/).filter(Boolean).pop() || a.root;
}
function filePath(item) {
  return item.root ? [item.root, item.path].filter(Boolean).join('/') : item.path;
}
function symbol(a) {
  if (a.type === 'attachment') return 'file';
  const key = a.id?.split('@')[0];
  return a.type === 'plugin' && Object.hasOwn(icons, key) ? key : a.type;
}
function toolIcon(item) {
  if (!item.icon) return icon(symbol(item));
  // SVG 只交给浏览器图片解码器，不把第三方标记插入文档。加载后立即释放临时 URL。
  const img = document.createElement('img');
  img.alt = '';
  const color = getComputedStyle(menu).color;
  const blob = new Blob([item.icon.replaceAll('currentColor', color)], { type: 'image/svg+xml' });
  const url = URL.createObjectURL(blob);
  img.onload = () => URL.revokeObjectURL(url);
  img.onerror = () => { URL.revokeObjectURL(url); img.replaceWith(icon(symbol(item))); };
  img.src = url;
  return img;
}
function same(a, b) {
  if (a.type !== b.type) return false;
  if (a.type === 'sketch') return a === b;
  return a.id ? a.id === b.id : a.path !== undefined ? a.path === b.path && a.root === b.root : a.label === b.label;
}

export function setupAddMenu({ send, changeSettings, changeGoal, refresh }) {
  let state;
  let plan;
  let planPending;
  let attachments = [];
  let directory = '';
  let root;
  let serial = 0;
  let requests = {};
  let timer;
  let rendered;
  const selected = () => plan ?? !!state?.plan;
  const close = () => { if (opened()) menu.hidePopover(); prompt.focus(); };
  const has = item => attachments.some(a => same(item, a));

  function togglePlan() {
    close();
    const value = !selected();
    if (state.threadId) planPending = changeSettings({ plan: value });
    else plan = value;
    refresh();
  }
  function editGoal() {
    close();
    $('objective').value = state.goal?.objective ?? '';
    $('clearGoal').hidden = !state.goal;
    $('saveGoal').disabled = !$('objective').value.trim();
    $('goalDialog').showModal();
    $('objective').focus();
  }
  function submitGoal(value) {
    $('goalDialog').close();
    changeGoal(value);
  }
  $('objective').oninput = () => { $('saveGoal').disabled = !$('objective').value.trim(); };
  $('cancelGoal').onclick = () => $('goalDialog').close();
  $('saveGoal').onclick = () => submitGoal($('objective').value.trim());
  $('clearGoal').onclick = () => submitGoal(null);

  function change(item, prior) {
    const index = attachments.findIndex(a => same(a, prior || item));
    if (index >= 0) {
      if (prior || item.type === 'attachment' && attachments[index] !== item) attachments[index] = item;
      else attachments.splice(index, 1);
    } else {
      if (attachments.length >= 16) { close(); refresh('一次最多添加 16 个附件。'); return false; }
      attachments.push(item);
    }
    rendered = undefined;
    refresh();
    return true;
  }
  const sketch = setupSketch(change);
  function chip(name, title, image, handler, remove) {
    const wrap = node('div', '', 'add-chip');
    const main = node(handler ? 'button' : 'span', '');
    main.append(icon(image), node('span', name));
    main.title = title;
    if (handler) main.onclick = handler;
    wrap.append(main);
    if (remove) {
      const clear = node('button', '×');
      clear.title = '移除' + title;
      clear.setAttribute('aria-label', clear.title);
      clear.onclick = remove;
      wrap.append(clear);
    }
    $('attachments').append(wrap);
  }
  function render() {
    // 刷新流式消息时保留附件按钮焦点，避免每一帧都重绘草图或重建输入栏。
    const key = JSON.stringify([state?.goal?.objective, state?.goal?.status, selected(), !!planPending, !!state?.turnId,
      !!state?.supportsAdd]);
    if (rendered === key) return;
    rendered = key;
    $('attachments').replaceChildren();
    if (state?.goal) {
      const status = { active: '目标', paused: '目标已暂停', complete: '目标已完成', blocked: '目标受阻',
        usageLimited: '额度不足', budgetLimited: '达到预算' }[state.goal.status] || '目标';
      chip(status + ' · ' + state.goal.objective, state.goal.objective, 'goal', editGoal);
    }
    $('planMode').hidden = !selected();
    $('addPlan').disabled = !!planPending || !state?.supportsAdd;
    $('addGoal').disabled = $('addSketch').disabled = search.disabled = !state?.supportsAdd;
    $('addPlan').setAttribute('aria-pressed', String(selected()));
    $('addPlan').querySelector('small').textContent = (selected() ? '关闭' : '开启') + '计划模式' + (state?.turnId ? '（下轮生效）' : '');
    $('addGoal').querySelector('small').textContent = state?.goal?.objective || '设置要持续追求的目标';
    for (const a of attachments) chip(label(a), filePath(a) || label(a), symbol(a),
      a.type === 'sketch' ? () => sketch(a) : null, () => change(a));
    $('fileDone').textContent = attachments.length ? '完成 (' + attachments.length + ')' : '完成';
  }

  function query(type, args) {
    const requestId = ++serial;
    requests[type] = requestId;
    send({ type, requestId, ...args });
  }
  function catalog(type) {
    $(type).replaceChildren(node('div', '正在读取…', 'add-note'));
    query(type, { threadId: state.threadId ?? null });
  }
  function searchFiles() {
    clearTimeout(timer);
    delete requests.files;
    const term = search.value.trim();
    const results = $('fileResults');
    if (!term && $('fileNav').hidden) { results.replaceChildren(); return; }
    results.replaceChildren(node('div', '正在查找…', 'add-note'));
    timer = setTimeout(() => query('files', { directory, ...(root && { root }), ...(term && { search: term }) }), term ? 140 : 0);
    if (term) search.scrollIntoView({ block: 'nearest' });
  }
  function browse(folder, folderRoot) {
    directory = folder;
    root = folderRoot;
    $('addMain').hidden = true;
    $('fileNav').hidden = false;
    $('directory').title = $('directory').textContent = filePath({ path: folder, root }) || '工程文件';
    search.value = '';
    menu.scrollTop = 0;
    search.focus({ preventScroll: true });
    searchFiles();
  }
  function main() {
    directory = search.value = '';
    root = undefined;
    $('addMain').hidden = false;
    $('fileNav').hidden = true;
    searchFiles();
    menu.scrollTop = 0;
  }
  function receive(data) {
    if (!opened() || requests[data.type] !== data.requestId) return;
    const files = data.type === 'files';
    const box = files ? $('fileResults') : $(data.type);
    box.replaceChildren();
    if (data.error) {
      const retry = node('button', '读取失败，点击重试', 'add-note');
      retry.title = data.error;
      retry.onclick = () => files ? searchFiles() : catalog(data.type);
      box.append(retry);
    } else if (!data.items.length) {
      const message = files ? (search.value.trim() ? '没有匹配的文件' : '空文件夹')
        : data.type === 'plugins' ? '暂无启用的插件' : '暂无已连接的应用';
      box.append(node('div', message, 'add-note'));
    } else for (const item of data.items) {
      const wrap = node('div', '', 'add-item');
      const b = node('button', '', 'add-row');
      b.append(toolIcon(item), node('span', label(item)));
      const detail = files ? (search.value.trim() ? filePath(item) : '') : item.description;
      if (detail) b.append(node('small', detail));
      b.title = filePath(item) || [item.name, detail].filter(Boolean).join(' · ');
      b.setAttribute('aria-pressed', String(has(item)));
      b.onclick = () => {
        if (!change(item)) return;
        b.setAttribute('aria-pressed', String(has(item)));
        if ($('fileNav').hidden) close();
      };
      wrap.append(b);
      if (item.type === 'folder') {
        const next = node('button', '');
        next.title = '打开 ' + filePath(item);
        next.setAttribute('aria-label', next.title);
        next.append(icon('next'));
        next.onclick = () => browse(item.path, item.root);
        wrap.append(next);
      }
      box.append(wrap);
    }
    if (data.more) box.append(node('div', '仅显示前 200 项，请输入文件名搜索。', 'add-note'));
    if (files && !$('addMain').hidden && search.value) search.scrollIntoView({ block: 'start' });
  }
  for (const [id, name] of [['addFile', 'file'], ['addGoal', 'goal'], ['addPlan', 'plan'], ['addSketch', 'sketch'], ['fileBack', 'back']])
    $(id).prepend(icon(name));
  $('addFile').onclick = () => {
    if (state?.supportsAdd) browse('');
    else { close(); send('file'); }
  };
  $('fileBack').onclick = () => directory ? browse(directory.split('/').slice(0, -1).join('/'), root)
    : root ? browse('') : main();
  $('fileDone').onclick = close;
  $('pickText').onclick = () => { close(); send('file'); };
  $('addGoal').onclick = editGoal;
  $('addPlan').onclick = togglePlan;
  $('planMode').prepend(icon('plan'));
  $('planMode').onclick = togglePlan;
  $('addSketch').onclick = () => { close(); sketch(); };
  search.oninput = searchFiles;
  // 无论实际连接到哪一版服务，“＋”都先展示同一个菜单。仅在选中文件项时调用旧选择器。
  menu.addEventListener('toggle', () => {
    trigger.setAttribute('aria-expanded', String(opened()));
    if (opened()) {
      main();
      place();
      for (const type of ['plugins', 'apps']) {
        if (state?.supportsAdd) catalog(type);
        else $(type).replaceChildren(node('div', '常驻服务更新后可用', 'add-note'));
      }
    } else {
      clearTimeout(timer);
      requests = {};
    }
  });
  function keys(e) {
    if (!opened() || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    // 打开“＋”后可以直接键入文件名，不必先把较长的应用列表滚到底部。
    if (!search.disabled && e.target !== search && e.key.length === 1 && e.key.trim()) {
      e.preventDefault();
      search.focus();
      search.value = e.key;
      return searchFiles();
    }
    if (e.key === 'Enter' && e.target === search) {
      e.preventDefault();
      $('fileResults').querySelector('.add-row')?.click();
    }
    if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const rows = [...menu.querySelectorAll('button:enabled, input:enabled')].filter(b => b.offsetHeight);
    const i = rows.indexOf(e.target);
    const next = i === -1 && e.key === 'ArrowUp' ? rows.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
    rows[next]?.focus();
  }
  trigger.onkeydown = menu.onkeydown = keys;
  window.addEventListener('resize', place);
  new ResizeObserver(place).observe($('composer'));

  return {
    receive,
    append: change,
    draft: () => attachments.length || plan ? { attachments, plan } : undefined,
    restore(draft) {
      attachments = draft?.attachments ?? [];
      plan = draft?.plan;
      rendered = undefined;
    },
    ready: () => attachments.length > 0,
    planning: selected,
    selection: () => !state?.threadId && plan ? { plan: true } : {},
    result(id) {
      if (id !== planPending) return false;
      planPending = undefined;
      return true;
    },
    update(next, changedProject, disabled) {
      const switched = next?.threadId !== state?.threadId;
      if (changedProject || switched || !next?.ready || disabled) {
        if (opened()) menu.hidePopover();
        $('goalDialog').close();
        $('sketchDialog').close();
        if (changedProject || switched || !next?.ready) planPending = undefined;
        if (switched && next?.threadId) plan = undefined;
      }
      state = next;
      trigger.disabled = disabled;
      $('ide').disabled = disabled;
      $('planMode').disabled = disabled || !!planPending || !state?.supportsAdd;
      $('attachments').inert = disabled;
      render();
    },
    submission(value) {
      let text = value;
      const refs = [];
      let size = 0;
      for (const a of attachments) {
        if (a.type === 'attachment') text += '\n\n' + a.label + '\n' + a.text;
        else if (a.type === 'sketch') {
          refs.push({ type: a.type, url: a.url });
          size += a.url.length;
        } else if (a.path) refs.push({ type: a.type, path: a.path });
        else refs.push({ type: a.type, id: a.id });
      }
      if (text.length > 32000) return { error: '消息和附件合计请控制在 32000 字符以内。' };
      if (size > 2800000) return { error: '草图合计过大，请分开发送。' };
      return { text, ...(refs.length && { attachments: refs }) };
    },
  };
}
