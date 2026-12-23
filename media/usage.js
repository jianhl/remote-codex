// 用量来自当前远端登录的 ChatGPT 账号。与当前线程使用的上下文长度分开显示。
const $ = id => document.getElementById(id);
const menu = $('usageMenu');
const trigger = $('connectionMenu');
const refresh = $('usageRefresh');
const content = $('usageContent');
const source = $('usageSource');

const unavailable = {
  apiKey: '当前使用 API Key，无法查看 ChatGPT 用量。请在远端用 ChatGPT 账号登录 Codex。',
  signedOut: '尚未登录 ChatGPT。请在执行端运行 codex login，使用 ChatGPT 账号登录后刷新。',
  provider: '当前模型提供商未提供 ChatGPT 用量。请确认远端 Codex 的登录方式。',
  cliMissing: '旧后台仍在运行。请在执行端安装标准 Codex 插件或配置 remoteCodex.executable，再刷新用量。',
  error: '读取用量失败。请检查远端网络、登录状态和 Codex 版本，然后刷新。',
};

function text(tag, value, className) {
  const node = document.createElement(tag);
  // 套餐、余额、额度分组名等均为远端数据，禁止作为 HTML 插入。
  node.textContent = value;
  if (className) node.className = className;
  return node;
}

function row(label, value) {
  const node = document.createElement('div');
  node.className = 'usage-row';
  node.append(text('span', label), text('strong', value));
  return node;
}

function duration(w) {
  const m = w.minutes;
  if (!m) return w.kind === 'primary' ? '主额度' : '次要额度';
  if (m === 10080) return '每周';
  if (m === 1440) return '每日';
  if (m % 1440 === 0) return m / 1440 + ' 天';
  if (m % 60 === 0) return m / 60 + ' 小时';
  return m + ' 分钟';
}

function quotaWindow(w) {
  const block = document.createElement('div');
  block.className = 'quota';
  const remaining = Math.max(0, 100 - w.usedPercent);
  const title = duration(w);
  const percent = n => n.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + '%';
  const meter = document.createElement('progress');
  meter.max = 100;
  meter.value = remaining;
  meter.setAttribute('aria-label', title + '剩余额度');
  if (remaining <= 10) meter.className = 'low';
  const line = text('small', '已用 ' + percent(w.usedPercent));
  if (w.resetsAt) {
    // App Server 返回 Unix 秒。浏览器按用户电脑的本地时区格式化，不采用远端服务器时区。
    const date = new Date(w.resetsAt * 1000);
    const time = date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    line.append(' · ' + time + ' 重置');
    line.title = date.toLocaleString('zh-CN');
  }
  block.append(row(title, '剩余 ' + percent(remaining)), meter, line);
  return block;
}

function renderUsage(data) {
  if (data.status !== 'ok') {
    content.append(text('p', unavailable[data.status] ?? unavailable.error));
    return;
  }
  if (data.plan) {
    const plan = data.plan.replaceAll('_', ' ').replace(/\b[a-z]/g, c => c.toUpperCase());
    source.append(' · ' + plan);
  }
  // 不从百分比推断能否发起新任务。仅在服务端明确指出限制时提示。
  if (data.allowed === false) content.append(text('p', '当前套餐内的常规用量已受限。', 'quota-warning'));
  if (data.limitError) content.append(text('p', '额度查询失败，请稍后刷新。'));
  else if (!data.groups.length) content.append(text('p', '当前账号未返回可显示的额度。'));
  for (const group of data.groups) {
    const section = document.createElement('section');
    section.className = 'usage-group';
    if (data.groups.length > 1 || group.name !== 'Codex') section.append(text('strong', group.name));
    for (const w of group.windows) section.append(quotaWindow(w));
    if (group.unlimited || group.balance !== undefined)
      section.append(row('积分余额', group.unlimited ? '不限' : group.balance));
    content.append(section);
  }
  const activity = document.createElement('section');
  activity.className = 'usage-activity';
  for (const [name, value] of [['累计 Token', data.lifetimeTokens], ['单日峰值 Token', data.peakDailyTokens]]) {
    if (Number.isSafeInteger(value)) activity.append(row(name, value.toLocaleString('zh-CN')));
  }
  if (activity.childElementCount) content.append(activity);
}

/** 原生 popover 在顶层绘制。输入框、侧栏和窗口高度均可能改变，不能把菜单固定在某个像素位置。 */
function place() {
  if (!menu.matches(':popover-open')) return;
  const anchor = trigger.getBoundingClientRect();
  const gap = 8;
  const left = Math.max(gap, Math.min(anchor.left, window.innerWidth - menu.offsetWidth - gap));
  // 高度极小时允许浮层覆盖部分输入区，保留可滚动空间和关闭按钮。
  const bottom = Math.max(gap, Math.min(window.innerHeight - anchor.top + gap, window.innerHeight - 160));
  menu.style.left = left + 'px';
  menu.style.bottom = bottom + 'px';
  menu.style.maxHeight = Math.max(0, window.innerHeight - bottom - gap) + 'px';
}

export function setupUsage(send, openProjects, openDetails) {
  let ready = false;
  let connection = '';
  let sequence = 0;
  const visible = () => menu.matches(':popover-open');
  // 不缓存上个工程或上次打开的结果。旧查询即使比新请求晚结束，也无法覆盖当前视图。
  function reset() {
    sequence++;
    source.textContent = connection;
    content.replaceChildren();
    content.setAttribute('aria-busy', 'false');
    refresh.disabled = !ready;
    $('usageProjects').disabled = !ready;
  }
  function load() {
    reset();
    menu.scrollTop = 0;
    if (!ready) {
      content.append(text('p', '请先连接远端常驻服务，再查看用量。'));
      return;
    }
    refresh.disabled = true;
    content.setAttribute('aria-busy', 'true');
    content.append(text('p', '正在读取 ChatGPT 用量…'));
    send({ type: 'usage', requestId: sequence });
  }
  menu.addEventListener('toggle', () => {
    trigger.setAttribute('aria-expanded', String(visible()));
    if (visible()) { load(); place(); }
    else reset();
  });
  refresh.onclick = load;
  $('usageProjects').onclick = () => { menu.hidePopover(); openProjects(); };
  $('usageDetails').onclick = () => { menu.hidePopover(); openDetails(); };
  new ResizeObserver(place).observe(document.querySelector('footer'));
  window.addEventListener('resize', place);
  return {
    update(label, connected, changedProject) {
      if (changedProject && visible()) menu.hidePopover();
      if (connection === label && ready === connected) return;
      connection = label;
      ready = connected;
      trigger.setAttribute('aria-label', label + '，查看 ChatGPT 用量');
      if (visible()) load();
    },
    receive(data) {
      if (!visible() || !ready || data.requestId !== sequence) return;
      refresh.disabled = false;
      content.replaceChildren();
      renderUsage(data);
      content.setAttribute('aria-busy', 'false');
      place();
    },
  };
}
