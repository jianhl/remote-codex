// 菜单位置依据真实触发器计算，左对齐输入框内的审批按钮。短窗口仅在菜单内滚动。
const $ = id => document.getElementById(id);
const menu = $('options');
const trigger = $('mode');
const choices = [...menu.querySelectorAll('[data-access]')];
const readOnly = document.querySelector('#info [data-access="readOnly"]');
export const accessNames = { ask: '请求批准', auto: '帮我批准', full: '完全访问', readOnly: '只读', custom: '自定义' };
const open = () => menu.matches(':popover-open');

function place() {
  if (!open()) return;
  const rect = trigger.getBoundingClientRect();
  const bottom = Math.max(6, Math.min(innerHeight - rect.top + 6, innerHeight - 166));
  menu.style.bottom = bottom + 'px';
  menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.maxHeight = Math.max(0, innerHeight - bottom - 6) + 'px';
}

export function setupPermissions(send, change) {
  let state;
  let draft;
  let pending;
  const selected = () => draft ?? (accessNames[state?.access] ? state.access : state?.workspaceAccess ??
    (state?.ready && !state.supportsSettings ? 'ask' : 'auto'));

  function draw() {
    const access = selected();
    trigger.dataset.access = access;
    trigger.textContent = accessNames[access] || '自定义';
    trigger.title = '审批方式 · ' + trigger.textContent;
    trigger.setAttribute('aria-label', trigger.title);
    for (const b of [...choices, readOnly]) {
      b.setAttribute('aria-pressed', String(b.dataset.access === access));
      // 旧服务有在途任务时仍允许查看完整的三项菜单。不能把旧布尔参数当作完全访问。
      b.disabled = trigger.disabled || !state?.supportsSettings &&
        (!!state?.turnId || ['auto', 'full'].includes(b.dataset.access));
    }
  }
  for (const b of [...choices, readOnly]) b.onclick = () => {
    const access = b.dataset.access;
    if (open()) menu.hidePopover();
    if (b === readOnly) b.closest('aside').hidden = true;
    if (selected() === access && (!state.threadId || !state.workspaceAccess || state.workspaceAccess === access)) return;
    // 新聊天也立即保存。旧后台没有工作区选择时，仍在首次提交时显式传递。
    if (!state.threadId || !state.supportsSettings) draft = access;
    if (state.supportsSettings && (state.threadId || state.workspaceAccess)) pending = change({ access });
    draw();
    trigger.focus();
  };
  $('permissionsHelp').onclick = () => { menu.hidePopover(); send('permissionsHelp'); };
  $('approvalSettings').onclick = () => send('approvalSettings');
  menu.addEventListener('toggle', () => {
    trigger.setAttribute('aria-expanded', String(open()));
    if (open()) { menu.scrollTop = 0; place(); }
  });
  menu.onkeydown = trigger.onkeydown = e => {
    if (!open() || !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const buttons = choices.filter(b => !b.disabled);
    if (!buttons.length) return;
    const index = buttons.indexOf(document.activeElement);
    const next = index < 0 && e.key === 'ArrowUp' ? buttons.length - 1 :
      (index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus();
  };
  new ResizeObserver(place).observe(trigger);
  window.addEventListener('resize', place);
  return {
    update(next, changedProject, sending) {
      const switched = next?.threadId !== state?.threadId;
      state = next;
      if (changedProject || switched || !state?.ready) pending = draft = undefined;
      trigger.disabled = !state?.ready || sending;
      if (open() && (trigger.disabled || switched || changedProject)) menu.hidePopover();
      draw();
    },
    result(id) {
      if (id !== pending) return false;
      pending = draft = undefined;
      return true;
    },
    selection() {
      // 不向旧后台暗示它已经拥有完全访问权限。
      if (!state.supportsSettings) return { readOnly: selected() === 'readOnly' };
      return !state.threadId ? { access: selected() } : {};
    },
  };
}
