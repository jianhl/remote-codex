import { createMarkdown } from '../src/markdown.ts';
import { idleForUpgrade } from '../src/protocol.ts';
import { executionHistory } from './executionHistory.js';
import { setupPictures } from './images.js';
import { formControls } from './elicitation.js';
import { questionForm } from './questions.js';
import { setupAddMenu } from './addMenu.js';
import { setupPermissions, accessNames } from './permissions.js';
import { setupModelPicker, level } from './modelPicker.js';
import hljs from 'highlight.js/lib/common';
import { editsIn, displayLines, destination, changeSummary } from '../src/changes.ts';
import { setupChatHistory, setupRename } from './chatHistory.js';
import { setupUsage } from './usage.js';

// 只允许离线渲染。图片先生成占位符，实际字节通过宿主按需取回。
const md = createMarkdown((code, lang) => {
  return lang && hljs.getLanguage(lang) ? hljs.highlight(code, { language: lang }).value : '';
});
const host = acquireVsCodeApi();
const $ = id => document.getElementById(id);
const input = $('prompt');
const send = data => host.postMessage(data);
let settingsSequence = 0;
function changeSettings(patch) {
  const requestId = ++settingsSequence;
  failure = '';
  if (!state.threadId && patch.access) send({ type: 'workspaceAccess', requestId, access: patch.access });
  else send({ type: 'settings', threadId: state.threadId, turnId: state.turnId ?? null, requestId, ...patch });
  return requestId;
}
const picker = setupModelPicker(send, changeSettings);
const permissions = setupPermissions(send, changeSettings);
const pictures = setupPictures(send, nearLatest);
const history = executionHistory(send, () => {
  renderChangeSummary(false);
  renderTasks(false);
});
const aside = document.querySelector('aside');
const usage = setupUsage(send, () => openLibrary(true), () => { aside.hidden = false; });
let state;
let sending = false;
let failure = '';
let upgrading = false;
let mapped = false;
let lastThread;
let lastProject;
let lastWindow;
let clockOffset = 0;
let runningKey = '';
const additions = setupAddMenu({ send, changeSettings, changeGoal, refresh: error => {
  failure = error || '';
  controls();
} });
// 草稿只在本窗口内存中按线程保存，不会发给其他电脑。切换工程时连同附件一起清空。
const drafts = new Map();
const deleted = new Set();
let draftThread;
function followThread(next) {
  if (next === draftThread) return;
  if (draftThread !== undefined && !sending && !deleted.has(draftThread)) {
    const added = additions.draft();
    if (input.value || added) {
      drafts.set(draftThread, { text: input.value, added });
      if (drafts.size > 20) drafts.delete(drafts.keys().next().value);
    } else drafts.delete(draftThread);
  }
  draftThread = next;
  if (sending) return;
  const draft = drafts.get(next);
  input.value = draft?.text || '';
  input.style.height = '';
  additions.restore(draft?.added);
  drafts.delete(next);
}
let recent = [];
let visiting = false;
let homeChatTransfer = false;
let homeThreadDelete = false;
let homeRunning = [];
let homeRename;
const chatHistory = setupChatHistory({ send, conversations, makeRow: recentRow, open: openHistory, visiting: () => visiting });
const rename = setupRename(send, renameChat);
const words = { inProgress: '执行中', completed: '已完成', failed: '失败', interrupted: '已中断',
  declined: '已拒绝', pending: '待处理', success: '成功', unconfirmed: '状态待确认' };

function followingTurn() {
  return !!state?.historySnapshot && state.tasks.at(-1)?.status === 'inProgress';
}

// 自绘线性图标。按钮仍有可由键盘和屏幕阅读器使用的名称。
const paths = {
  question: 'M7 19l-4 1 1-4a9 9 0 1 1 3 3ZM9.5 9a2.5 2.5 0 1 1 4 2L12 12.4v1.1M12 16.5h.01',
  close: 'M6 6l12 12M18 6 6 18', expand: 'm5 9 7 7 7-7',
  pencil: 'm3 21 2-6L17 3a2.8 2.8 0 0 1 4 4L9 19ZM14 6l4 4',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 14q0 1 1 1h10q1 0 1-1l1-14M10 10v7m4-7v7',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  mic: 'M8 6a4 4 0 0 1 8 0v6a4 4 0 0 1-8 0zM4 11a8 8 0 0 0 16 0M12 19v3',
  back: 'M20 12H4m7-7-7 7 7 7', toggle: 'M5 12h.1M12 12h.1M19 12h.1',
  history: 'M3 4v6h6M3.5 10A9 9 0 1 1 5 18M12 7v5l3 2',
  settings: 'M10 2h4l1 3 3 1 2-.5 2 4-2 2v2l2 2-2 4-3-1-2 1-1 3h-4l-1-3-2-1-3 1-2-4 2-2v-2L2 9l2-4 3 1 2-1z M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  new: 'M12 4H6Q3 4 3 7v11q0 3 3 3h11q3 0 3-3v-6M10 15l1-4 8-8q2-2 3 1l-8 10z',
  add: 'M12 4v16M4 12h16', send: 'M12 20V4M5 11l7-7 7 7', interrupt: 'M7 7h10v10H7Z',
  copy: 'M6 8h7q3 0 3 3v7q0 3-3 3H6q-3 0-3-3v-7q0-3 3-3M9 5q0-2 3-2h6q3 0 3 3v7q0 3-2 3',
  edit: 'M4 20l1-5L17 3q2-2 4 1l-1 3L9 19Zm11-15 4 4',
  openFile: 'M13 4h7v7m0-7L10 14M10 5H5Q3 5 3 7v12q0 2 2 2h12q2 0 2-2v-5',
  review: 'M2 12Q6 5 12 5T22 12Q18 19 12 19T2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  ide: 'M12 2v3M5 5l2 2M2 12h3M5 19l2-2M19 5l-2 2M10 10l10 4-4 2-2 5z',
  computer: 'M4 6q0-2 2-2h12q2 0 2 2v10H4zM2 17h20v2H2z',
};
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}
function element(tag, text, className) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}
function button(text, handler, className) {
  const b = element('button', text, className);
  b.onclick = handler;
  return b;
}
function tool(name, title, action) {
  const b = button('', action);
  b.title = title;
  b.setAttribute('aria-label', title);
  b.append(icon(name));
  return b;
}
for (const name of ['back', 'toggle', 'history', 'settings', 'new', 'computer', 'add', 'ide', 'send', 'interrupt'])
  $(name).append(icon(name));
$('renameCurrent').append(icon('pencil'));
$('renameCurrent').onclick = () => rename.open({ id: state.threadId, title: $('title').textContent });

function copy(text) {
  const b = tool('copy', '复制', () => {
    send({ type: 'copy', text });
    b.textContent = '✓';
    setTimeout(() => b.replaceChildren(icon('copy')), 1300);
  });
  return b;
}
function controls(changedProject = false) {
  const busy = !!state?.turnId;
  const blocked = !state?.ready || sending || switching;
  const writerConflict = !!state?.writerConflict;
  const following = followingTurn();
  // 独立进程能查看另一端的进度和编辑草稿。只有订阅该轮的客户端才能追加或中断。
  input.disabled = blocked || writerConflict;
  const disabled = input.disabled || following;
  const canSteer = busy && state.supportsSteer;
  additions.update(state, changedProject, disabled);
  const content = !!input.value.trim() || additions.ready();
  if ((input.value || content) && !disabled && !document.hidden) cancelQuestionTimeouts();
  const stop = busy && (!canSteer || !content);
  $('send').disabled = disabled || !content || stop;
  $('send').hidden = stop;
  $('send').title = following ? '请在执行端追加消息' : canSteer ? '追加到当前执行中的任务' : '发送';
  $('send').setAttribute('aria-label', $('send').title);
  const canSwitch = !busy || !!state?.running;
  $('new').disabled = blocked || !canSwitch;
  $('back').disabled = blocked;
  $('interrupt').title = '停止本轮任务';
  $('interrupt').hidden = !stop;
  $('interrupt').disabled = disabled;
  $('history').disabled = blocked;
  $('importChat').hidden = !homeChatTransfer;
  $('importChat').disabled = blocked;
  $('renameCurrent').disabled = blocked || !state?.threadId || !state.supportsThreadRename;
  if ($('library').open) libraryControls();
  input.placeholder = writerConflict ? '历史会话只读' : following ? '另一端正在执行，可先编辑草稿…'
    : additions.planning() ? '描述你的任务以生成计划…' : canSteer ? '补充要求，按 Enter 追加到当前任务…'
    : busy ? '任务正在运行…' : state?.threadId ? '提出后续变更要求' : '随心输入';
  const error = failure || state?.notice;
  $('alert').hidden = !error;
  $('alert').querySelector('span').textContent = error ?? '';
  $('retryThread').hidden = !writerConflict;
  $('retryThread').textContent = state?.historySnapshot ? '刷新记录' : '重试接续';
  $('retryThread').disabled = blocked || switching;
  permissions.update(state, changedProject, sending || writerConflict || following);
  const live = state?.live;
  const notes = [];
  if (live && !!live.plan !== !!state.plan) notes.push('下轮' + (state.plan ? '开启' : '关闭') + '计划模式');
  if (live?.access && live.access !== state.access)
    notes.push('本轮仍为' + accessNames[live.access] + '，下轮切换为' + accessNames[state.access]);
  if (live && (live.model !== state.model || live.effort !== state.effort || live.serviceTier !== state.serviceTier))
    notes.push('本轮仍使用 ' + live.model + ' ' + level(live.effort) + '，新设置下轮生效');
  if (state?.settingsNote) notes.push(state.settingsNote);
  if (switching) notes.push('正在打开会话…');
  if (upgrading) notes.push('正在更新此工程的常驻服务，稍后会自动恢复会话。');
  $('settingsNote').hidden = !notes.length;
  $('settingsNote').textContent = notes.join(' · ');
  $('autoResult').hidden = !state?.autoResult;
  $('autoResult').textContent = state?.autoResult || '';
  picker.update(state, changedProject, sending || writerConflict || following);
}
function selections() {
  return { ...picker.selection(), ...permissions.selection(), ...additions.selection() };
}
function changeGoal(objective) {
  if (sending || !state?.ready || state.writerConflict) return;
  const action = { type: 'goal', objective, threadId: state.threadId, ...(!state.threadId && selections()) };
  sending = true;
  failure = '';
  controls();
  send(action);
}
function submit() {
  if ($('send').disabled) return;
  const submission = additions.submission(input.value);
  if (submission.error) { failure = submission.error; return controls(); }
  sending = true;
  failure = '';
  controls();
  // 运行中追加时绑定轮次。会话状态过期时让后台拒绝，禁止静默改成新一轮发送。
  if (state.turnId) {
    const afterEntryId = state.tasks.find(task => task.id === state.turnId)?.entries.at(-1)?.id;
    send({ type: 'steer', ...submission, threadId: state.threadId, turnId: state.turnId, afterEntryId });
  } else send({ type: 'send', ...submission, threadId: state.threadId, ...selections() });
}
function cancelQuestionTimeouts() {
  for (const form of $('approvals').querySelectorAll('.question')) form.cancelTimeout();
}
input.oncompositionstart = cancelQuestionTimeouts;
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !input.disabled && (input.value || additions.ready())) cancelQuestionTimeouts();
});
input.oninput = () => {
  input.style.height = 'auto';
  input.style.height = Math.min(200, input.scrollHeight) + 'px';
  controls();
};
input.onkeydown = e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
};
$('send').onclick = submit;
$('interrupt').onclick = () => send({ type: 'interrupt', threadId: state.threadId, turnId: state.turnId });
function switchChat(threadId) {
  if (sending || switching) return;
  chatHistory.close();
  if (threadId && threadId === state.threadId) {
    if (!state.writerConflict && !state.historySnapshot) return input.focus();
    switching = true;
    failure = '';
    controls();
  }
  send({ type: 'switch', threadId });
}
$('retryThread').onclick = () => switchChat(state.threadId);
$('new').onclick = () => switchChat(null);
$('settings').onclick = () => send('settings');
$('editor').onclick = () => send('editor');
$('startInTerminal').onclick = () => send('startInTerminal');
$('ide').onclick = () => send('context');
$('reconnect').onclick = () => send('reconnect');
$('toggle').onclick = () => { aside.hidden = !aside.hidden; };
// 新服务支持将当前轮留在后台。旧服务依然允许在运行中只读浏览。
$('back').onclick = () => state?.turnId && !state.running ? openLibrary() : $('new').click();

function messageBody(text, context, plain) {
  const el = element('div', undefined, plain ? 'content' : 'markdown');
  // 唯一允许写入 HTML 的位置。原始 HTML 已被 markdown-it 禁用，代码内容经过转义。
  const result = md(text, plain);
  el.innerHTML = result.html;
  for (const link of el.querySelectorAll('button.address-link')) {
    const index = Number(link.dataset.index);
    const address = result.addresses[index];
    const request = { type: 'openAddress', ...context, index, address };
    if (!link.textContent.trim()) link.textContent = address;
    link.title = '选择打开方式 · ' + address;
    link.setAttribute('aria-haspopup', 'listbox');
    link.onclick = event => {
      event.stopPropagation();
      send(request);
    };
    // 识别的是原始链接的目标，Markdown 里显示的文字可能只是「管理页面」。
    if (new URL(address).hostname === 'localhost') continue;
    const forward = button('通过端口转发打开', event => {
      event.stopPropagation();
      send({ ...request, forward: true });
    }, 'address-forward');
    forward.type = 'button';
    forward.title = '通过端口转发打开 · ' + address;
    forward.prepend(icon('openFile'));
    link.after(forward);
  }
  if (plain) return el;
  for (const link of el.querySelectorAll('button.file-link')) {
    const index = Number(link.dataset.index);
    const { location } = result.files[index];
    const ref = { ...context, index };
    const row = element('span', undefined, 'file-target');
    const title = link.textContent.trim();
    // 标题就是路径（包括反引号路径）时只显示一次。
    let path = link;
    if (title && title !== location) {
      path = element('button', location);
      link.after(' ', row);
    } else {
      if (!title) link.textContent = location;
      link.replaceWith(row);
    }
    path.classList.add('file-path');
    for (const button of new Set([link, path])) {
      button.type = 'button';
      button.disabled = mapped;
      button.title = (mapped ? '手工映射的文件请复制路径到执行端打开' : '在 VS Code 中打开') + ' · ' + location;
      button.onclick = event => {
        event.stopPropagation();
        if (event.detail < 2) send({ type: 'openMessageFile', ...ref });
      };
    }
    const copyPath = tool('copy', '复制完整文件路径', event => {
      event.stopPropagation();
      send({ type: 'copyMessagePath', ...ref });
    });
    copyPath.className = 'copy-path';
    row.append(path, copyPath);
  }
  if (result.pictures.length) pictures.mount(el, result.pictures, context);
  for (const block of el.querySelectorAll('pre')) {
    const code = block.querySelector('code');
    if (!code) continue;
    const bar = element('div', undefined, 'codebar');
    bar.append(element('small', code.className.replace('language-', '') || '代码'), copy(code.textContent));
    block.before(bar);
  }
  return el;
}
function bindChange(box, key, target, hint, expanded) {
  box.dataset.key = key;
  box.open = expanded.has(key);
  box.title = hint + ' · 单击展开或折叠，Ctrl+Enter 左右对比修改前后';
  box.onkeydown = event => {
    if (!(event.ctrlKey || event.metaKey) || event.key !== 'Enter') return;
    event.stopPropagation();
    event.preventDefault();
    send({ type: 'openDiff', ...target });
  };
}
function fileButton(icon, hint, name, type, ref) {
  const b = tool(icon, hint, event => {
    event.preventDefault();
    event.stopPropagation();
    if (event.detail < 2) send({ type, ...ref });
  });
  b.setAttribute('aria-label', hint + ' ' + name);
  b.onkeydown = event => event.stopPropagation();
  return b;
}
function changeCounts(plus, minus) {
  const wrap = element('span', undefined, 'diff-counts');
  wrap.append(element('small', '+' + plus, 'completed'), element('small', '−' + minus, 'failed'));
  return wrap;
}
function changeRow({ turnId, entryId, index, change, status, archived }, { threadId, cwd, workspace }, preview, expanded) {
  const row = element('details', undefined, 'change operation');
  const target = destination(change);
  const path = target === change.path ? change.path : change.path + ' → ' + target;
  const ref = { threadId, turnId, entryId, index, preview };
  bindChange(row, 'changes:' + turnId + ':' + entryId + ':' + index, ref, path, expanded);
  const title = element('summary');
  const label = target !== change.path ? '移动' : ({ add: '新增', delete: '删除' })[change.kind?.type] || '编辑';
  const lines = displayLines(change);
  let plus = 0, minus = 0;
  for (const line of lines) {
    if (line.mark === '+') plus++;
    if (line.mark === '-') minus++;
  }
  // 优先显示文件名，完整路径仍可悬停查看，长路径不能撑宽侧栏。
  const name = target.split(/[\\/]/).at(-1);
  const unavailable = archived ? '导入的文件变更仅供阅览' : (workspace?.id ?? cwd) !== currentProject() ? '请在所属工程打开文件'
    : status === 'completed' && change.kind?.type === 'delete' ? '文件已删除'
    : status !== 'completed' && change.kind?.type === 'add' ? '新增文件尚未写入工程' : '';
  const actions = element('span', undefined, 'file-actions');
  const hint = mapped ? '在 VS Code 中打开文件（远程只读）' : '在 VS Code 中打开文件';
  const open = fileButton('openFile', unavailable || hint, name, 'openFile', ref);
  open.className = 'open-file';
  open.disabled = !!unavailable;
  const review = fileButton('review', '阅览修改前后对比', name, 'openDiff', ref);
  review.className = 'review-file';
  actions.append(open, review);
  title.append(element('b', label), element('code', name),
    element('small', words[status] ?? status ?? '', status === 'completed' ? 'change-status' : 'status'),
    change.truncated ? element('small', '记录不完整') : changeCounts(plus, minus), actions);
  row.append(title);
  // 关闭时只生成标题，避免成千行补丁在流式输出期间反复创建 DOM 节点。
  const showPatch = () => {
    if (!row.open || row.childElementCount > 1) return;
    const content = element('pre');
    for (const { text, mark } of lines)
      content.append(element('div', text, mark === '+' ? 'addition' : mark === '-' ? 'deletion' : ''));
    if (!lines.length) content.textContent = '没有文本变化';
    row.append(content);
  };
  row.ontoggle = showPatch;
  showPatch();
  return { row, plus, minus };
}

// 标题只处理折叠和键盘快捷键。鼠标通过文件行末的两个独立按钮打开文件或阅览对比。
function fileChanges(task, location, preview, expanded = new Set()) {
  const edits = editsIn(task);
  if (!edits.length) return;
  const request = { threadId: location.threadId, turnId: task.id, preview };
  const group = element('details', undefined, 'changes');
  const heading = element('summary');
  const key = 'changes:' + task.id;
  bindChange(group, key, request, '文件变更', expanded);
  const files = new Set(edits.map(e => e.change.path)).size;
  heading.append(element('b', '文件变更'), element('span', files + ' 个文件 · ' + edits.length + ' 次编辑', 'change-total'));
  group.append(heading);
  let added = 0, removed = 0;
  for (const edit of edits) {
    const { row, plus, minus } = changeRow(edit, location, preview, expanded);
    group.append(row);
    added += plus;
    removed += minus;
  }
  heading.append(edits.some(e => e.change.truncated) ? element('small', '记录不完整') : changeCounts(added, removed));
  return group;
}

// 底栏汇总本会话的编辑。仅在打开时构建文件行，沿用每次修改原本的轮次和文件序号。
const changeList = $('changeList');
const viewChanges = $('viewChanges');
let summaryKey;
function showChanges(open) {
  changeList.hidden = !open;
  viewChanges.textContent = open ? '收起变更' : '查看变更';
  viewChanges.setAttribute('aria-expanded', String(open));
  if (!open) changeList.replaceChildren();
}
function renderChangeSummary(reset) {
  const summary = $('changeSummary');
  if (reset || !state?.ready || !state.threadId) {
    showChanges(false);
    summaryKey = undefined;
    summary.hidden = true;
  }
  if (!state?.ready || !state.threadId) return;
  const data = changeSummary(history.tasks(state.tasks), state.cwd);
  summary.hidden = !data.edits.length;
  if (summary.hidden) { showChanges(false); return; }
  $('changeFiles').textContent = '此智能体修改了 ' + data.files + ' 个文件';
  $('changeLines').textContent = data.incomplete ? '记录不完整' : '+' + data.added + '  -' + data.removed;
  if (changeList.hidden) return;
  const key = JSON.stringify(data.edits);
  if (summaryKey === key && changeList.childElementCount) return;
  summaryKey = key;
  const expanded = new Set([...changeList.querySelectorAll('details[open]')].map(row => row.dataset.key));
  const top = changeList.scrollTop;
  changeList.replaceChildren(...data.edits.reverse().map(edit => changeRow(edit, state, false, expanded).row));
  changeList.scrollTop = top;
}
viewChanges.onclick = () => {
  showChanges(changeList.hidden);
  if (!changeList.hidden) renderChangeSummary(false);
};
$('changeSummary').onkeydown = event => {
  if (event.key === 'Escape') { showChanges(false); viewChanges.focus(); }
};

// 收起时只构造摘要。历史卡片、命令组和输出都在首次展开时才创建内容。
function disclosure(className, key, summary, open, populate) {
  const box = element('details', undefined, className);
  box.dataset.key = key;
  box.append(summary);
  box.open = open;
  const show = () => {
    if (box.open && box.childElementCount === 1) populate(box);
  };
  box.ontoggle = show;
  show();
  return box;
}

// 仅合并相邻且已经结束的命令。进度说明、追加消息和执行中的命令都保留各自的位置。
function* steps(entries) {
  let commands = [];
  for (const entry of entries) {
    if (entry.kind === 'command' && ['completed', 'failed', 'declined', 'interrupted'].includes(entry.status)) {
      commands.push(entry);
    } else {
      if (commands.length) yield commands;
      commands = [];
      yield entry;
    }
  }
  if (commands.length) yield commands;
}

function displayEntry(e, task, previewContext, expanded) {
  const context = previewContext || { threadId: state.threadId, turnId: task.id, preview: false };
  const keyFor = entry => 'operation:' + context.turnId + ':' + entry.id;
  if (Array.isArray(e)) {
    if (e.length === 1) return displayEntry(e[0], task, previewContext, expanded);
    const key = 'commands:' + keyFor(e[0]);
    const summary = element('summary');
    summary.append(element('b', '已运行 ' + e.length + ' 条命令'));
    const failed = e.filter(command => command.status === 'failed').length;
    const skipped = e.filter(command => ['declined', 'interrupted'].includes(command.status)).length;
    if (failed) summary.append(element('small', failed + ' 条失败', 'failed'));
    if (skipped) summary.append(element('small', skipped + ' 条未执行完'));
    // 用户正在看的单条命令刚刚并入一组时，保持输出可见。
    const open = expanded.has(key) || e.some(entry => expanded.has(keyFor(entry)));
    return disclosure('commands', key, summary, open, box => {
      for (const entry of e) box.append(displayEntry(entry, task, previewContext, expanded));
    });
  }
  let gallery;
  if (e.pictures?.length) {
    gallery = element('div', undefined, 'entry-pictures');
    for (let index = 0; index < e.pictures.length; index++) {
      const slot = element('span', undefined, 'picture');
      slot.dataset.index = index;
      gallery.append(slot);
    }
    pictures.mount(gallery, e.pictures.map(image => ({ ...image, alt: image.name })),
      { ...context, entryId: e.id, itemPicture: true });
  }
  if (gallery && e.kind === 'tool') {
    const box = element('div', undefined, 'image-step');
    box.append(element('small', e.text), gallery);
    if (e.output) {
      const key = keyFor(e);
      box.append(disclosure('operation', key, element('summary', '工具详情'), expanded.has(key),
        details => details.append(element('pre', e.output))));
    }
    return box;
  }
  if (['command', 'tool'].includes(e.kind)) {
    const key = keyFor(e);
    const summary = element('summary');
    summary.append(element('b', e.kind === 'command' ? '运行' : '调用'), element('code', e.text),
      element('small', words[e.status] ?? e.status, e.status === 'failed' ? 'failed' : ''));
    return disclosure('operation', key, summary, expanded.has(key), box => {
      const info = [e.cwd, e.exitCode != null && '退出码 ' + e.exitCode, e.durationMs != null && e.durationMs + ' ms'];
      if (info.some(Boolean)) box.append(element('small', info.filter(Boolean).join(' · ')));
      box.append(element('pre', [e.text, e.output].filter(Boolean).join('\n')));
    });
  }
  const user = e.kind === 'user';
  const box = element('article', undefined, e.kind);
  const actions = element('div', undefined, 'message-actions');
  const at = e.startedAtMs ? e.startedAtMs / 1000 : user ? task?.startedAt : task?.completedAt;
  if (at) actions.append(element('small', new Date(at * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })));
  actions.append(copy(e.text));
  if (user && task) actions.append(tool('edit', '编辑后重新发送', () => {
    input.value = e.text; input.oninput(); input.focus();
  }));
  box.append(messageBody(e.text || (user ? '' : '…'), { ...context, entryId: e.id }, user));
  if (gallery) box.append(gallery);
  box.append(actions);
  return box;
}

function submissionTime(time) {
  return time ? '最后提交于 ' + new Date(time).toLocaleString('zh-CN') : '暂无提交时间';
}
function relativeTime(time) {
  if (!time) return '时间未知';
  const m = Math.max(0, Math.floor((Date.now() - time) / 60000));
  return !m ? '刚刚' : m < 60 ? m + ' 分钟前' : m < 1440 ? Math.floor(m / 60) + ' 小时前' : Math.floor(m / 1440) + ' 天前';
}
function liveLabel(row) {
  return row.pending === 'approval' ? '待审批' : row.pending === 'question' ? '待回答' : '执行中';
}
function chatRow(row, choice, fromHistory = false, running) {
  const item = element('div', undefined, 'chat-row');
  item.dataset.id = row.id;
  item.append(choice);
  if (state?.ready && state.supportsThreadRename) {
    const edit = tool('pencil', '重命名聊天', () => rename.open(row, fromHistory));
    edit.className = 'rename-chat';
    edit.setAttribute('aria-label', '重命名聊天 · ' + row.title);
    edit.setAttribute('aria-haspopup', 'dialog');
    item.append(edit);
    item.onkeydown = event => {
      if (event.key !== 'F2' || event.isComposing) return;
      event.preventDefault();
      edit.click();
    };
  }
  if (state?.ready && (fromHistory ? homeThreadDelete : state.supportsThreadDelete)) {
    const remove = tool('trash', running ? '请等待任务结束后再删除' : '删除聊天',
      () => send({ type: 'deleteChat', threadId: row.id, fromHistory }));
    remove.className = 'delete-chat';
    remove.disabled = !!running;
    remove.setAttribute('aria-label', '删除聊天 · ' + row.title);
    remove.setAttribute('aria-haspopup', 'dialog');
    item.append(remove);
  }
  if (state?.ready && (fromHistory ? homeChatTransfer : state.supportsChatArchive)) {
    const download = tool('download', '导出完整聊天（含执行记录和图片）', () => send({ type: 'exportChat', threadId: row.id, fromHistory }));
    download.className = 'export-chat';
    download.setAttribute('aria-label', '导出聊天 · ' + row.title);
    item.append(download);
  }
  return item;
}

function recentRow(row, running, action, fromHistory = false) {
  // 当前会话所在的后台持续发送快照。其他工作区使用历史页随附的运行状态。
  if (!running && row.project !== currentProject()) running = row.activity;
  const b = button('', action, 'recent');
  const stamp = element('small', running ? liveLabel(running) : relativeTime(row.updated));
  if (!running) stamp.dataset.submitted = row.updated || 0;
  else stamp.className = running.pending ? 'waiting' : 'inProgress';
  stamp.title = submissionTime(row.updated);
  b.disabled = !state?.ready;
  b.classList.toggle('selected', row.id === state?.threadId);
  if (row.id === state?.threadId) b.setAttribute('aria-current', 'true');
  b.title = [row.title, row.projectName && (row.project?.startsWith('workspace:') ? row.projectName : row.project),
    stamp.title].filter(Boolean).join('\n');
  b.append(element('span', row.title), stamp);
  return chatRow(row, b, fromHistory, running);
}

function conversations(rows, all) {
  const running = visiting ? homeRunning : state?.running ?? [];
  const live = new Map(running.map(row => [row.id, row]));
  if (all && visiting) {
    for (const row of state?.running ?? []) live.set(row.id, { ...row, project: currentProject() });
  }
  // 线程刚开始时可能还未进入 thread/list。活动项也按提交时间参与排序。
  const items = [...rows.values()];
  for (const row of live.values()) if (!rows.has(row.id)) items.push(row);
  return { items, live };
}

function openHistory(row) {
  if (!state?.ready || switching || sending) return;
  if (row.id === state.threadId || !visiting && (!row.project || row.project === currentProject()))
    return switchChat(row.id);
  switching = true;
  failure = '';
  controls();
  send({ type: 'openHistory', threadId: row.id });
}

function recentRows() {
  const live = new Map((state?.running ?? []).map(row => [row.id, row]));
  const combined = [...live.values()].map(row => recent.find(t => t.id === row.id) ?? row)
    .concat(recent.filter(row => !live.has(row.id)));
  const list = $('recent');
  list.replaceChildren();
  for (const row of combined.slice(0, 6)) {
    list.append(recentRow(row, live.get(row.id), () => {
      if (state.turnId && !state.running && row.id !== state.threadId) return openLibrary();
      switchChat(row.id);
    }));
  }
}

function renderRunning() {
  const running = state?.running ?? [];
  const key = JSON.stringify([state?.threadId, running, homeRunning]);
  if (runningKey === key) return;
  runningKey = key;
  $('activeChats').hidden = !running.length;
  $('activeChats').replaceChildren(String(running.length), element('span', ' 个执行中'));
  $('activeChats').setAttribute('aria-label', running.length + ' 个执行中');
  const pending = running.find(t => t.id !== state?.threadId && t.pending);
  const other = $('otherRequest');
  other.hidden = !pending;
  other.replaceChildren();
  if (pending) {
    other.append(element('span', liveLabel(pending) + ' · ' + pending.title), countdown(pending, '默认处理'));
    other.onclick = () => switchChat(pending.id);
    other.title = '切换到 ' + pending.title;
  }
  recentRows();
  chatHistory.render();
  if (library.open && rows.length && viewed === currentProject()) listRows();
}
// 只更新相对时间标签。不会因点击、刷新或时间流逝改变记录的时间戳和排列顺序。
setInterval(() => {
  for (const el of document.querySelectorAll('[data-submitted]')) el.textContent = relativeTime(Number(el.dataset.submitted));
}, 60000);
function requestRecent() {
  if (state?.ready) send({ type: 'browse', cursor: null, recent: true });
}

function renderTitle(tasks = history.tasks(state?.tasks ?? [])) {
  const title = state?.threadTitle || recent.find(t => t.id === state?.threadId)?.title ||
    (tasks.length ? taskTitle(tasks[0]) : '聊天');
  $('title').textContent = title;
  $('renameCurrent').title = state?.threadId && state.supportsThreadRename ? title + '\n重命名聊天' : title;
  $('renameCurrent').setAttribute('aria-label', state?.threadId && state.supportsThreadRename ? '重命名聊天 · ' + title : title);
}

function renameChat(id, title) {
  if (state?.threadId === id && state.threadTitle !== title) {
    state.threadTitle = title;
    renderTitle();
  }
  const item = recent.find(t => t.id === id);
  if (item && item.title !== title) {
    item.title = title;
    recentRows();
  }
  chatHistory.rename(id, title);
  const session = rows.find(t => t.id === id);
  if (session && session.title !== title) {
    session.title = title;
    if (library.open) listRows();
  }
}
function removeChat(id) {
  if (deleted.has(id)) return;
  deleted.add(id);
  drafts.delete(id);
  rename.removed(id);
  chatHistory.remove(id);
  recent = recent.filter(row => row.id !== id);
  recentRows();
  rows = rows.filter(row => row.id !== id);
  if (selected === id) {
    selected = older = null;
    reading = verified = false;
    pages = [null];
    $('preview').replaceChildren(element('p', '选择一条会话查看内容。'));
    libraryControls();
  }
  if (library.open && viewed) listRows();
}
function nearLatest() {
  const el = $('scroll');
  return el.scrollHeight - el.scrollTop - el.clientHeight < 65 || lastThread !== state?.threadId;
}
function historyButton(page, label, action) {
  const wrap = element('div', undefined, 'history-page');
  const load = button(page?.pending ? '正在加载…' : page?.error ? '重试' : label, action);
  load.disabled = !!page?.pending;
  if (page?.error) wrap.append(element('small', page.error, 'error'));
  wrap.append(load);
  return wrap;
}

function completeEntries(block, task, source) {
  const page = source.entryPage(task.id);
  if (!state.supportsHistoryPages || !task.earlierEntries || page?.next === null) return false;
  if (!page) source.loadEntries(task);
  if (page?.error) block.append(historyButton(page, '重试', () => {
    source.loadEntries(task);
    block.querySelector('.history-page')?.replaceWith(element('small', '正在读取执行记录…'));
  }));
  else block.append(element('small', '正在读取执行记录…'));
  return true;
}

function taskTitle(task) {
  return task.title || task.entries.find(e => e.kind === 'user')?.text.trim().slice(0, 120)
    || task.entries.find(e => e.kind === 'assistant')?.text.trim().slice(0, 120) || '任务记录';
}

function turnCard(task, status, expanded, populate) {
  const key = 'turn:' + task.id;
  const header = element('summary');
  const title = taskTitle(task);
  header.title = title;
  const label = element('span', title, 'turn-title');
  const at = task.startedAt || task.completedAt;
  header.append(icon('history'), label);
  if (at) header.append(element('small', new Date(at * 1000).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }), 'turn-time'));
  header.append(element('small', status, task.status));
  return disclosure('turn history-turn', key, header, expanded.has(key), populate);
}

function renderTasks(follow = nearLatest()) {
  const tasks = history.tasks(state?.tasks ?? []);
  const timeline = $('timeline');
  const scroll = $('scroll');
  const previousTop = scroll.scrollTop;
  const same = lastThread === state?.threadId;
  const focused = same && timeline.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = focused?.closest('summary')?.parentElement.dataset.key;
  const expanded = new Set();
  const collapsed = new Set();
  if (same) for (const box of timeline.querySelectorAll('details[data-key]')) {
    if (box.open && !box.closest('.commands:not([open])')) expanded.add(box.dataset.key);
    else collapsed.add(box.dataset.key);
  }
  lastThread = state?.threadId;
  renderTitle(tasks);
  $('back').hidden = !tasks.length;
  timeline.replaceChildren();
  timeline.hidden = false;
  $('tasks').replaceChildren();
  $('empty').hidden = !!tasks.length;
  $('count').textContent = tasks.length;
  if (!tasks.length) $('tasks').append(element('p', '提交消息后可跟踪每次任务。'));
  const page = history.turnPage();
  const more = state?.supportsHistoryPages && state.earlierTurns && page?.next !== null;
  if (more) timeline.append(historyButton(page, '加载更早的对话', history.loadTurns));
  let replyList;
  for (const [i, task] of tasks.entries()) {
    const pending = state.approvals.find(a => a.turnId === task.id);
    const status = pending ? pending.questions ? '等待回答' : '等待审批'
      : state.historySnapshot && task.status === 'inProgress' ? '另一端执行中' : words[task.status] ?? task.status;
    const older = i < tasks.length - 1 && task.status !== 'inProgress' && !pending && task.id !== state.replyCard?.turnId;
    const populate = block => {
      const list = renderTurn(block, task, status, older, expanded, collapsed);
      if (list) replyList = list;
    };
    const block = older ? turnCard(task, status, expanded, populate) : element('section', undefined, 'turn');
    if (!older) populate(block);
    timeline.append(block);
    const row = button('', () => {
      aside.hidden = true;
      if (older) block.open = true;
      block.scrollIntoView({ block: 'start' });
    }, 'task');
    row.append(element('small', String(i + 1).padStart(2, '0') + '  ·  ' + status, task.status),
      element('span', taskTitle(task)));
    $('tasks').prepend(row);
  }
  if (more) $('tasks').append(historyButton(page, '加载更早的对话', history.loadTurns));
  $('approvals').firstElementChild?.bindReplyList?.(replyList);
  if (focused?.isConnected) focused.focus({ preventScroll: true });
  else if (focusKey) timeline.querySelector('details[data-key="' + CSS.escape(focusKey) + '"] > summary')?.focus({ preventScroll: true });
  pictures.collect();
  scroll.scrollTop = follow ? scroll.scrollHeight : previousTop;
}

function renderTurn(block, task, status, older, expanded, collapsed) {
  const process = element('details', undefined, 'progress');
  const live = task.status === 'inProgress';
  const key = 'progress:' + (live ? 'live:' : '') + task.id;
  process.dataset.key = key;
  const seconds = Math.round((task.durationMs || 0) / 1000);
  const duration = seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒' : seconds + ' 秒';
  const heading = task.status === 'completed' ? seconds ? '已工作 ' + duration : '执行记录' : status;
  process.append(element('summary', heading, live ? 'inProgress' : undefined));
  const more = completeEntries(process, task, history);
  for (const step of task.plan ?? []) process.append(element('p', (step.status === 'completed' ? '✓ ' : '○ ') + step.step));
  const final = [];
  const supplements = new Map();
  let replyList;
  for (const e of steps(task.entries)) {
    if (e.kind === 'files') continue;
    const node = displayEntry(e, task, undefined, expanded);
    if (e.kind === 'assistant' && e.phase !== 'commentary') {
      if (state.replyCard?.numbered && task.id === state.replyCard.turnId && e === task.entries.at(-1))
        replyList = node.querySelector('.markdown > :is(ol, ul)');
      final.push(node);
      continue;
    }
    // 流式消息可能还没有 phase。后面已有其他步骤时，原文留在对应的执行位置。
    if (final.length) process.append(...final.splice(0));
    if (e.kind === 'user') {
      if (e === task.entries[0] && !more && !e.status) {
        block.append(node);
        continue;
      }
      node.classList.add('supplement');
      node.querySelector('.message-actions').prepend(element('small', e.status === 'queued' ? '已发送，等待接收'
        : e.status === 'unconfirmed' ? '本轮已结束，未确认接收' : '已追加'));
      supplements.set(node, process.lastElementChild);
    }
    process.append(node);
  }
  if (process.childElementCount > 1 + supplements.size) {
    process.open = expanded.has(key) || (live || older || more) && !collapsed.has(key);
    block.append(process);
    // 收起执行记录仍展示用户消息，展开时按原来的前一个节点放回，连续追加也能保持顺序。
    if (supplements.size) {
      process.ontoggle = () => {
        if (process.open) {
          for (const [node, previous] of supplements) previous.after(node);
        } else process.after(...supplements.keys());
      };
      if (!process.open) process.ontoggle();
    }
  } else {
    if (task.status !== 'completed') block.append(element('small', status, 'status ' + task.status));
    block.append(...supplements.keys());
  }
  const group = fileChanges(task, state, false, expanded);
  if (group) block.append(group);
  block.append(...final);
  if (task.error) block.append(element('p', task.error, 'error'));
  return replyList;
}
// 倒计时只负责显示，截止时间与最终决定由远端常驻服务掌握。使用双方时差校正本地显示。
function countdown(request, label = request.defaultLabel) {
  const el = element('small', '', 'countdown');
  if (request.deadline) {
    el.dataset.deadline = request.deadline;
    el.dataset.label = label;
  }
  return el;
}
function tick() {
  for (const el of document.querySelectorAll('[data-deadline]')) {
    const seconds = Math.max(0, Math.ceil((Number(el.dataset.deadline) - Date.now() - clockOffset) / 1000));
    const text = seconds ? seconds + ' 秒后' + el.dataset.label : '正在处理…';
    if (el.textContent !== text) el.textContent = text;
  }
}
setInterval(tick, 250);

function renderApprovals() {
  const wrap = $('approvals');
  // 保持审批框及其滚动位置稳定，避免流式输出中途重建按钮导致误点。
  const approvals = state?.approvals?.length ? state.approvals : state?.replyCard ? [state.replyCard] : [];
  const key = approvals.map(a => a.token).join(',');
  if (wrap.dataset.key === key) {
    approvals.forEach((a, i) => wrap.children[i].updateQuestion?.(a));
    return;
  }
  wrap.dataset.key = key;
  const saved = new Map([...wrap.children].map(el => [el.dataset.token, el]));
  wrap.replaceChildren();
  for (const a of approvals) {
    const old = saved.get(a.token);
    if (old) { old.updateQuestion?.(a); wrap.append(old); continue; }
    if (a.questions) {
      wrap.append(questionForm(a, { ordinary: a === state.replyCard, canCancel: state.supportsFirstChoice,
        element, button, tool, icon, countdown, send, error: text => {
        failure = text;
        controls();
      } }));
      continue;
    }
    const box = element('section', undefined, 'approval');
    box.dataset.token = a.token;
    const decide = decision => {
      for (const b of box.querySelectorAll('button')) b.disabled = true;
      send({ type: 'decide', token: a.token, decision });
    };
    box.append(element('b', a.form ? a.title : '需要审批 · ' + a.title), countdown(a), element('p', a.reason));
    if (a.detail) box.append(element('pre', a.detail));
    if (a.form) formControls(box, a, { element, button, send });
    else if (a.options) {
      a.options.forEach((option, index) => {
        if (option.detail) box.append(element('pre', option.detail));
        box.append(button(option.label, () => {
          for (const b of box.querySelectorAll('button')) b.disabled = true;
          send({ type: 'approvalOption', token: a.token, index });
        }, option.label === '允许本次' ? 'primary' : ''));
      });
    } else {
      box.append(button('拒绝', () => decide('decline')));
      if (a.canAccept !== false) box.append(button('允许本次', () => decide('accept'), 'primary'));
    }
    wrap.append(box);
  }
}

window.addEventListener('message', ({ data }) => {
  if (data.type === 'chatDeleted') return removeChat(data.threadId);
  // 早于删除发出的分页请求可能更晚到达。
  if ((data.type === 'chatHistory' || data.type === 'page') && data.rows && deleted.size)
    data.rows = data.rows.filter(row => !deleted.has(row.id));
  if (data.type === 'renameResult') return rename.receive(data);
  if (data.type === 'entryHistory' && data.preview) return previewHistory.receive(data);
  if (data.type === 'turnHistory' || data.type === 'entryHistory') return history.receive(data);
  if (['plugins', 'apps', 'files'].includes(data.type)) return additions.receive(data);
  if (data.type === 'approvalCancelled') {
    for (const section of $('approvals').children) if (section.dataset.token === data.token)
      for (const b of section.querySelectorAll('button')) b.disabled = false;
    return;
  }
  if (data.type === 'picture') { pictures.receive(data); return; }
  if (data.type === 'models') { picker.receive(data); return; }
  if (data.type === 'settingsResult') {
    if (data.threadId !== state?.threadId) return;
    if (!picker.result(data.requestId) && !permissions.result(data.requestId) && !additions.result(data.requestId)) return;
    failure = data.error || '';
    return controls();
  }
  let changedProject = false;
  if (data.type === 'snapshot') {
    const wasReady = state?.ready;
    const priorTurn = state?.turnId;
    const previousRename = state?.lastRename;
    state = data.state;
    visiting = !!data.visiting;
    homeChatTransfer = visiting ? !!data.homeChatTransfer : !!state?.supportsChatArchive;
    homeThreadDelete = visiting ? !!data.homeThreadDelete : !!state?.supportsThreadDelete;
    homeRunning = data.homeRunning ?? [];
    if (!state?.ready) chatHistory.close();
    upgrading = !!data.upgrading;
    mapped = !!data.mapped;
    clockOffset = state?.serverTime ? state.serverTime - Date.now() : 0;
    failure = data.terminalStarting ? '正在通过 VS Code 终端启动常驻服务，就绪后会自动重连。' : data.error;
    if (!state) sending = switching = false;
    const folder = data.folder ?? '';
    const projectKey = data.projectKey ?? folder;
    const windowKey = data.windowKey ?? projectKey;
    changedProject = projectKey !== lastProject;
    if (changedProject || !state?.ready) rename.close();
    history.update(state, projectKey);
    $('reconnect').hidden = !!data.terminalStarting || !!state?.ready && !data.needsUpgrade;
    $('startInTerminal').hidden = !!data.terminalStarting || !data.canStartInTerminal || !!state?.ready;
    if (changedProject || !state?.ready) pictures.collect(true);
    if (windowKey !== lastWindow) {
      // 真正更换窗口工程时清空。仅打开其他工作区的会话时由 followThread 按线程保存草稿。
      lastWindow = windowKey;
      drafts.clear();
      deleted.clear();
      draftThread = undefined;
      input.value = '';
      additions.restore();
    }
    if (changedProject) {
      lastProject = projectKey;
      sending = switching = false;
      chatHistory.close();
      library.close();
      recent = [];
      runningKey = '';
    }
    if (state?.lastDeleted) removeChat(state.lastDeleted);
    if (state?.ready) followThread(state.threadId ?? null);
    // 服务可合并连续的流式快照，仅在标题实际变化时刷新列表。
    if (!changedProject && state?.ready) {
      for (const [before, after] of [[homeRename, data.homeRename], [previousRename, state.lastRename]]) {
        if (after && (before?.id !== after.id || before?.title !== after.title)) renameChat(after.id, after.title);
      }
    }
    homeRename = data.homeRename;
    if (state?.ready && (!wasReady || changedProject)) {
      requestRecent();
    }
    $('project').textContent = data.projectName || folder.split(/[\\/]/).pop() || '工程会话';
    $('project').title = state?.workspace?.file || data.projectName || folder;
    $('local').textContent = state?.workspace ? '当前工作区' : '当前工程';
    if (!library.open) $('scope').textContent = $('scope').title = data.projectName || folder;
    const remote = { wsl: 'WSL', 'ssh-remote': 'SSH', windows: 'Windows', macos: 'macOS',
      'local-wsl': '本地 → WSL', 'local-ssh': '本地 → SSH' }[data.remote] ?? 'Linux';
    const mode = state?.writerConflict ? '只读' : followingTurn() ? '同步中' : '常驻';
    $('connection').textContent = remote + ' · ' + (state?.ready ? mode : data.terminalStarting ? '终端启动中' : failure ? '已断开' : '连接中');
    $('connectionMenu').title = state?.ready ? '查看用量 · ' + (data.targetHost || remote) + ' · ' + state.cwd : '查看用量';
    $('connection').title = [remote, data.targetHost, state?.cwd, state?.connections && state.connections + ' 个连接'].filter(Boolean).join(' · ');
    $('connection').classList.toggle('online', !!state?.ready);
    usage.update($('connection').textContent, !!state?.ready, changedProject);
    const dl = document.querySelector('dl');
    dl.replaceChildren();
    const waiting = data.needsUpgrade && state?.ready && !idleForUpgrade(state);
    const grace = state?.idleSeconds;
    const duration = grace % 60 === 0 ? grace / 60 + ' 分钟' : grace + ' 秒';
    for (const [name, value] of [['服务更新', waiting && '等待整个工程空闲后自动更新'],
      ['执行主机', data.targetHost], ['执行目录', state?.cwd], ['已连接窗口', state?.connections],
      ['后台模式', '独立常驻服务'], ['编辑器上下文', data.ideContext],
      ['当前会话', state?.historySnapshot && (followingTurn() ? '另一端执行中，自动同步记录' :
        state.writerConflict ? '其他后台正在使用' : '查看历史，尚未占用写入权')],
      ['执行中会话', state?.running?.length], ['缓存会话', state?.cachedThreads],
      ['自动回收', grace && '全部断开且空闲 ' + duration + '后停止工程服务'],
      ['审批方式', accessNames[state?.access]], ['提问与审批', data.interaction],
      ['常驻服务版本', state?.agentVersion || (state?.pid && '未报告版本')], ['宿主 PID', data.hostPid], ['服务 PID', state?.pid],
      ['Codex CLI 版本', state?.cli?.version],
      ['CLI 来源', { extension: '标准 Codex 插件 · 自动跟随', standalone: '独立安装', custom: '指定路径' }[state?.cli?.source]],
      ['Codex PID', state?.codexPid], ['模型', state?.model && state.model + ' · ' + level(state.effort)], ['会话 ID', state?.threadId], ['执行轮次 ID', state?.turnId],
      ['上下文', state?.context && state.context.used + ' / ' + state.context.limit]]) {
      if (value || value === 0) dl.append(element('dt', name), element('dd', value));
    }
    if (wasReady && !library.open && (priorTurn && !state?.turnId ||
      lastThread !== state?.threadId && !state?.threadId)) requestRecent();
    // 问题或审批会占用底部空间。先记住用户是否在跟随最新内容，表单布局完成后再滚动。
    // 如果用户已经上翻阅读历史，其他设备的实时事件就不应把他拉回最下方。
    const follow = nearLatest();
    renderRunning();
    renderApprovals();
    renderChangeSummary(changedProject || state?.threadId !== lastThread);
    tick();
    renderTasks(follow);
    if (data.catalog && state?.ready && !library.open) {
      send('catalogOpened');
      openLibrary(true);
    }
  } else if (data.type === 'usage') {
    // 查询结果独立于对话渲染，避免丢失输入内容或更改任务状态。
    usage.receive(data);
    return;
  } else if (data.type === 'attachment') {
    return additions.append(data);
  } else if (data.type === 'chatHistory') {
    return chatHistory.receive(data);
  } else if (data.type === 'page' && data.recent) {
    // 新旧后台的列表请求耗时可能不同，迟到的快速列表不能覆盖已打开的历史浏览器分页。
    if ((data.project ?? data.cwd) !== currentProject()) return;
    recent = data.rows;
    recentRows();
    renderTasks();
  } else if (['projects', 'page', 'preview'].includes(data.type)) {
    libraryAnswer(data);
  } else if (data.type === 'switched') {
    switching = false;
    chatHistory.close();
    library.close();
    failure = '';
    requestRecent();
  } else if (data.type === 'goalResult') {
    sending = false;
    failure = data.error || '';
    if (!failure) picker.sent();
    input.focus();
  } else if (data.type === 'sent') {
    picker.sent();
    input.value = '';
    input.style.height = '';
    additions.restore();
    sending = false;
  } else if (data.type === 'failure') {
    sending = switching = false;
    for (const button of document.querySelectorAll('#approvals button')) button.disabled = false;
    for (const form of document.querySelectorAll('#approvals .question')) form.retryQuestion();
    if (library.open) {
      browsing = reading = false;
      $('problem').textContent = data.message;
      $('problem').hidden = false;
    } else failure = data.message;
  }
  controls(changedProject);
  if (data.type === 'sent' || data.type === 'switched' && !state?.writerConflict) input.focus();
});

function openLibrary(global = false) {
  chatHistory.close();
  if (!state?.ready) return;
  library.showModal();
  if (global) showProjects();
  else showCurrentProject();
}
$('project').onclick = () => openLibrary();
document.addEventListener('click', e => {
  if (!e.target.closest('aside,#toggle,#usageDetails')) aside.hidden = true;
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') aside.hidden = true;
});
// 工程会话列表独立于实时任务。选中行只读预览，加载按钮才会触发 thread/resume。
const library = $('library');
let rows = [];
let cursor = null;
let selected = null;
let browsing = false;
let switching = false;
let reading = false;
let pages = [null];
let older = null;
let viewed = '';
let verified = false;
let projectCursor = null;
const directories = new Map();

function currentProject() { return state?.workspace?.id ?? state?.cwd; }

function showCurrentProject() {
  if (!state?.ready) return;
  showSessions(currentProject(), state.workspace?.name ?? state.cwd);
}

// 全局目录按需加载，每页只接收各目录的会话数量和最新时间，无需预读任何其他工程的对话。
function showProjects(more = false) {
  if (!more) {
    directories.clear();
    projectCursor = null;
    viewed = '';
    selected = null;
    $('projectSearch').value = '';
    $('scope').textContent = '当前远端 · 全部工程';
    $('projects').replaceChildren(element('p', '正在汇总工程…'));
    $('totals').textContent = '';
  }
  $('catalog').hidden = false;
  $('browser').hidden = true;
  $('problem').hidden = true;
  browsing = true;
  libraryControls();
  send({ type: 'projects', cursor: projectCursor });
}

function showSessions(id, label) {
  viewed = id;
  $('scope').textContent = $('scope').title = label;
  $('search').value = '';
  $('catalog').hidden = true;
  $('browser').hidden = false;
  listPage();
}

function projectRows() {
  const matches = $('projectSearch').value.toLowerCase().trim();
  const list = $('projects');
  list.replaceChildren();
  const groups = [...directories.values()].sort((a, b) => b.updated - a.updated);
  for (const row of groups) {
    const path = row.workspaceFile || row.cwd;
    if (!(row.name + ' ' + path).toLowerCase().includes(matches)) continue;
    const id = row.id ?? row.cwd;
    const choice = button('', () => showSessions(id, row.id ? row.name : row.cwd), 'directory');
    const name = element('strong', row.name);
    if (id === currentProject()) name.append(element('small', row.id ? '当前工作区' : '当前工程', 'tag'));
    const summary = [row.count + (projectCursor ? '+' : '') + ' 个会话'];
    if (row.updated) summary.push(new Date(row.updated).toLocaleString('zh-CN'));
    choice.append(name, element('code', path), element('small', summary.join(' · ')));
    list.append(choice);
  }
  $('totals').textContent = '已发现 ' + directories.size + ' 个工程';
  if (!list.childElementCount) list.append(element('p', '没有匹配的工程。'));
  $('nextProjects').hidden = !projectCursor;
}

$('global').onclick = () => showProjects();
$('local').onclick = showCurrentProject;
$('projectSearch').oninput = projectRows;
$('nextProjects').onclick = () => showProjects(true);


function libraryControls() {
  const foreign = viewed !== currentProject();
  const live = !foreign && selected === state?.threadId && state?.turnId;
  const busy = !!state?.turnId && !state.running && !foreign && !live;
  $('local').disabled = $('global').disabled = $('nextProjects').disabled = browsing || switching || !state?.ready;
  $('refresh').disabled = $('more').disabled = browsing || switching || !state?.ready;
  $('load').disabled = switching || !state?.ready || !selected || busy || !live && (reading || !verified);
  $('older').hidden = !older;
  $('newer').hidden = pages.length <= 1;
  $('older').disabled = $('newer').disabled = reading || switching || !state?.ready;
  $('help').textContent = !state?.ready ? '常驻服务已断开' : busy ? '当前任务结束后可切换会话'
    : switching ? '正在加载会话…' : live ? '同一任务正在执行，可返回实时对话' : '只读预览 · 第 ' + pages.length + ' 页';
  $('load').textContent = foreign ? '在所属工程加载' : selected && selected === state?.threadId && state?.model ? '回到当前会话' : '加载会话';
}

function listPage(more = false) {
  if (!more) {
    rows = [];
    selected = cursor = null;
    pages = [null];
    older = null;
    reading = false;
    $('preview').replaceChildren(element('p', '选择一条会话查看内容。'));
    $('sessions').replaceChildren(element('p', '正在读取工程会话…'));
    $('more').hidden = true;
  }
  browsing = true;
  $('problem').hidden = true;
  libraryControls();
  send({ type: 'browse', cursor, project: viewed });
}

function readPage() {
  reading = true;
  verified = false;
  $('preview').replaceChildren(element('p', '正在读取会话…'));
  $('problem').hidden = true;
  libraryControls();
  send({ type: 'preview', threadId: selected, cursor: pages.at(-1), project: viewed });
}

function listRows() {
  const matches = $('search').value.trim().toLowerCase();
  const list = $('sessions');
  list.replaceChildren();
  for (const row of rows) {
    if (!(row.title + ' ' + row.id).toLowerCase().includes(matches)) continue;
    const choice = button('', () => {
      if (switching) return;
      selected = row.id;
      pages = [null];
      older = null;
      for (const other of list.querySelectorAll('.session')) other.classList.toggle('selected', other === choice);
      readPage();
    }, 'session');
    choice.classList.toggle('selected', row.id === selected);
    const source = { vscode: 'VS Code', exec: 'CLI', cli: 'CLI', appServer: 'App Server' }[row.source] || 'Codex';
    const live = state?.running?.find(t => t.id === row.id);
    const status = live ? liveLabel(live) + (row.id === state.threadId ? ' · 当前' : '') : row.id === state?.threadId ? state.turnId ? '执行中 · 当前' : '当前' : ({ active: '执行中', systemError: '异常' }[row.status] || '历史');
    choice.title = row.title + '\n' + row.id;
    choice.append(element('span', row.title),
      element('small', [source, status, submissionTime(row.updated)].join(' · ')));
    list.append(chatRow(row, choice, false, live));
  }
  if (!list.childElementCount) list.append(element('p', matches ? '当前列表中没有匹配的会话。' : '此工程暂无会话。'));
}

let previewPage;
const previewHistory = executionHistory(data => send({ ...data, preview: true }), () => {
  if (library.open && !reading && previewPage?.threadId === selected) renderPreview(previewPage, true);
});

function libraryAnswer(answer) {
  if (!library.open) return;
  if (answer.type === 'projects') {
    if ($('catalog').hidden) return;
    browsing = false;
    for (const row of answer.projects) {
      const id = row.id ?? row.cwd;
      const old = directories.get(id);
      if (old) {
        old.count += row.count;
        old.updated = Math.max(old.updated, row.updated);
      } else directories.set(id, row);
    }
    projectCursor = answer.next;
    projectRows();
    return;
  }
  if ((answer.project ?? answer.workspace?.id ?? answer.cwd) !== viewed) return;
  if (answer.type === 'page') {
    browsing = false;
    cursor = answer.next;
    $('more').hidden = !cursor;
    const seen = new Set(rows.map(row => row.id));
    rows.push(...answer.rows.filter(row => !seen.has(row.id)));
    listRows();
    return;
  }
  // 用户可能在读取期间点了另一行，丢弃上一条延迟返回的预览。
  if (selected !== answer.threadId) return;
  reading = false;
  verified = true;
  older = answer.next;
  previewPage = answer;
  previewHistory.update(undefined);
  previewHistory.update({ ...answer, ready: true, supportsHistoryPages: state.supportsHistoryPages }, viewed);
  renderPreview(answer, false);
}

function renderPreview(answer, refresh) {
  const preview = $('preview');
  const top = refresh ? preview.scrollTop : 0;
  const expanded = new Set(refresh ? [...preview.querySelectorAll('details[open]')].map(row => row.dataset.key) : []);
  const tasks = previewHistory.tasks(answer.tasks);
  preview.replaceChildren(element('small', answer.threadId));
  if (!answer.tasks.length) preview.append(element('p', '该会话暂无任务。'));
  for (const task of tasks) {
    const status = words[task.status] ?? task.status;
    const populate = block => {
      const group = fileChanges(task, answer, true, expanded);
      completeEntries(block, task, previewHistory);
      for (const e of steps(task.entries)) {
        if (e.kind !== 'files') block.append(displayEntry(e, undefined, {
          threadId: answer.threadId, turnId: task.id, preview: true,
        }, expanded));
        else if (group && !group.parentNode) block.append(group);
      }
      if (task.error) block.append(element('p', task.error, 'error'));
    };
    if (task !== tasks.at(-1)) preview.append(turnCard(task, status, expanded, populate));
    else {
      const block = element('section', undefined, 'turn');
      populate(block);
      block.append(element('small', status, task.status));
      preview.append(block);
    }
  }
  preview.scrollTop = top;
  pictures.collect();
}

$('search').oninput = listRows;
$('refresh').onclick = () => $('catalog').hidden ? listPage() : showProjects();
$('more').onclick = () => listPage(true);
$('older').onclick = () => { pages.push(older); readPage(); };
$('newer').onclick = () => { pages.pop(); readPage(); };
$('close').onclick = () => library.close();
$('load').onclick = () => {
  if (viewed !== currentProject()) {
    send({ type: 'openOwner', threadId: selected });
    library.close();
    return;
  }
  if (selected === state.threadId && !state.historySnapshot && (state.model || state.turnId)) { library.close(); renderTasks(); return; }
  switching = true;
  libraryControls();
  send({ type: 'switch', threadId: selected });
};
library.addEventListener('close', () => pictures.collect());
library.onclose = () => { switching = browsing = false; };
send('ready');
