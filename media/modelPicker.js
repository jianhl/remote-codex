// 新聊天使用本地草稿。已有会话更改后立即发送，直到后台确认前，拖动中的选择只显示在本窗口。
const $ = id => document.getElementById(id);
const menu = $('modelMenu');
const trigger = $('model');
const slider = $('effort');
const levels = new Map(Object.entries({ none: '无', minimal: '最低', low: '低', medium: '中',
  high: '高', xhigh: '超高', max: 'Max', ultra: 'Ultra', persistent: '持续' }));
export const level = id => levels.get(id) || id || '默认';
const speedName = tier => ({ priority: '快速', ultrafast: '极速' })[tier.id] || tier.name;
const displayName = model => (model.name || model.id || '默认模型').replace(/^(GPT-[\d.]+)-([A-Za-z]+)$/i, '$1 $2');
const open = () => menu.matches(':popover-open');

// 优先让浮层右边缘和模型按钮对齐。短窗口保留浮层自身的滚动条，不挤压消息区。
function place() {
  if (!open()) return;
  const rect = trigger.getBoundingClientRect();
  const bottom = Math.max(6, Math.min(innerHeight - rect.top + 8, innerHeight - 156));
  menu.style.bottom = bottom + 'px';
  menu.style.left = Math.max(8, Math.min(rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.maxHeight = Math.max(0, innerHeight - bottom - 6) + 'px';
}

export function setupModelPicker(send, change) {
  let state;
  let models = [];
  let defaults = {};
  let draft;
  let pending;
  let page = 'main';
  let loading = false;
  let error = '';

  function load() {
    if (loading || !state?.ready) return;
    loading = true;
    error = '';
    send({ type: 'models' });
    draw();
  }
  // 新聊天可读工程设置，已加载的线程以服务端实际值为准。自定义模型不在列表时仍保留其名称。
  function current() {
    const choice = draft || (state?.model ? state : defaults);
    const id = choice.model || models.find(m => m.isDefault)?.id;
    const model = models.find(m => m.id === id) || { id, efforts: [] };
    // 某些 CLI 将长时持续模式也编码为 effort。它不是比 Ultra 更高的普通档位，
    // 不应让用户把滑杆拖到最右时误启用。保留已在外部开启的模式名称。
    const efforts = model.efforts.filter(e => e !== 'persistent');
    const effort = !efforts.length || efforts.includes(choice.effort) ? choice.effort : model.defaultEffort || efforts[0];
    const tiers = state?.supportsServiceTier ? model.tiers ?? [] : [];
    const tier = choice.serviceTier === undefined ? model.defaultTier : choice.serviceTier;
    return { model, efforts, effort: choice.effort === 'persistent' ? 'persistent' : effort || model.defaultEffort,
      tiers, tier: tier ?? null };
  }
  function publish() {
    if (draft && state?.threadId && state.supportsSettings) pending = change(draft);
  }
  function select(model, effort, tier, commit = true) {
    draft = { model: model.id, effort };
    pending = undefined;
    // 显式 null 可以关闭线程上一次使用的加速。旧版后台不识别速度，不向它发送这个字段。
    if (state.supportsServiceTier) draft.serviceTier = tier;
    if (commit) publish();
    show('main');
  }
  function row(title, detail, selected, click) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(selected));
    const label = document.createElement('span');
    label.textContent = title;
    if (detail) {
      const small = document.createElement('small');
      small.textContent = detail;
      label.append(small);
    }
    button.append(label);
    $('modelRows').append(button);
    button.onclick = () => {
      click();
      $(page === 'main' ? 'pickModel' : 'modelBack').focus();
    };
  }
  function list(selection) {
    const { model, tiers, tier, effort } = selection;
    $('modelRows').replaceChildren();
    $('refreshModels').hidden = page !== 'models';
    $('refreshModels').disabled = loading;
    $('listTitle').textContent = page === 'models' ? '选择模型' : '生成速度';
    if (page === 'speed') {
      row('标准', '', !tier || tier === 'default', () => select(model, effort, null));
      for (const t of tiers) row(speedName(t), t.description || '可能消耗更多额度', tier === t.id,
        () => select(model, effort, t.id));
    } else {
      if (loading || error || !models.length) {
        const hint = document.createElement('small');
        hint.textContent = loading ? '正在读取模型…' : error || '当前提供商未列出可选模型';
        $('modelRows').append(hint);
      }
      if (effort === 'persistent' && selection.efforts.length) row('恢复常规强度', '', false,
        () => select(model, selection.efforts.includes(model.defaultEffort) ? model.defaultEffort : selection.efforts[0], tier));
      for (const m of models) {
        row(displayName(m), m.isDefault ? '默认模型' : '', model.id === m.id, () => {
          if (m.id === model.id) return show('main');
          // 不把上一个模型的特有强度或计费速度自动带入新模型。
          select(m, m.defaultEffort || m.efforts[0], m.defaultTier ?? null);
        });
      }
      if (draft && !pending) row('撤销本次选择', '沿用当前会话设置', false, () => { draft = undefined; show('main'); });
      const configured = models.find(m => m.id === defaults.model) || models.find(m => m.isDefault);
      if (configured && state?.model) row('使用 Codex 默认设置', displayName(configured), false, () => {
        const effort = configured.efforts.includes(defaults.effort) ? defaults.effort : configured.defaultEffort;
        const tier = configured.tiers?.some(t => t.id === defaults.serviceTier) ? defaults.serviceTier : configured.defaultTier;
        select(configured, effort, tier ?? null);
      });
    }
  }

  function draw() {
    const selection = current();
    const { model, efforts, effort, tiers, tier } = selection;
    const speed = tiers.find(t => t.id === tier);
    const label = displayName(model) + ' ' + level(effort);
    trigger.title = label + (speed ? ' · ' + speedName(speed) : '');
    trigger.querySelector('span').textContent = displayName(model);
    // 独立的强度标签不随过长的模型名称被截断。
    trigger.querySelector('em').textContent = ' ' + level(effort);
    trigger.setAttribute('aria-label', '模型与推理强度 · ' + trigger.title);
    trigger.classList.toggle('accelerated', !!speed);
    if (!open()) return;
    if (page !== 'main') { list(selection); place(); return; }
    $('speed').disabled = !tiers.length;
    $('speed').classList.toggle('accelerated', !!speed);
    $('speed').title = !tiers.length ? '当前模型未提供速度选项' : '生成速度 · ' + (speed ? speedName(speed) : '标准');
    $('effortLabel').textContent = level(effort);
    $('pickModel').querySelector('span').textContent = displayName(model);
    $('pickModel').title = displayName(model);
    const persistent = effort === 'persistent';
    $('effortTrack').hidden = efforts.length < 2 || persistent;
    $('modelHint').hidden = !$('effortTrack').hidden;
    $('modelHint').textContent = loading ? '正在读取模型…' : error || (persistent ? '持续模式已固定推理强度'
      : efforts.length ? '仅支持当前强度' : '当前模型未提供推理档位');
    // 原生 range 提供键盘和拖动语义。圆点与填充进度以手柄中心的实际可移动距离为基准。
    const index = Math.max(0, efforts.indexOf(effort));
    slider.max = String(Math.max(1, efforts.length - 1));
    slider.value = String(index);
    slider.disabled = efforts.length < 2;
    slider.setAttribute('aria-valuetext', level(effort));
    slider.title = '推理强度 · ' + level(effort);
    const dots = $('effortDots');
    if (dots.childElementCount !== efforts.length)
      dots.replaceChildren(...efforts.map(() => document.createElement('i')));
    dots.style.setProperty('--progress', index / Number(slider.max) * 100 + '%');
    place();
  }

  function show(next) {
    page = next;
    $('modelMain').hidden = page !== 'main';
    $('modelList').hidden = page === 'main';
    menu.scrollTop = 0;
    draw();
  }
  slider.oninput = () => {
    const { model, efforts, tier } = current();
    select(model, efforts[Number(slider.value)], tier, false);
  };
  // 拖动时即时预览，在松开手柄时才发一次设置请求。
  slider.onchange = publish;
  $('pickModel').onclick = () => {
    show('models');
    ($('modelRows').querySelector('[aria-pressed=true]') || $('modelBack')).focus();
  };
  $('speed').onclick = () => { show('speed'); $('modelBack').focus(); };
  $('modelBack').onclick = () => {
    const focus = page === 'speed' ? 'speed' : 'pickModel';
    show('main');
    $(focus).focus();
  };
  $('refreshModels').onclick = load;
  menu.addEventListener('toggle', () => {
    trigger.setAttribute('aria-expanded', String(open()));
    if (open()) {
      show('main');
    }
  });
  new ResizeObserver(place).observe(trigger);
  window.addEventListener('resize', place);

  return {
    // Webview 只发送用户明确选过的覆盖项。仅查看弹窗、按 Esc 或追加消息都不会改变设置。
    selection: () => pending ? {} : draft ?? {},
    sent() { if (!pending) draft = undefined; draw(); },
    result(id) {
      if (id !== pending) return false;
      draft = pending = undefined;
      draw();
      return true;
    },
    update(next, changedProject, sending) {
      const reloaded = changedProject || !state?.ready;
      const switched = state?.threadId !== next?.threadId;
      const changed = reloaded || switched || !next?.ready || next.model !== state.model
        || next.effort !== state.effort || next.serviceTier !== state.serviceTier;
      if (!next?.ready || changedProject) {
        models = [];
        defaults = {};
        loading = false;
        error = '';
      }
      if (changedProject || switched && !sending || !next?.ready) draft = pending = undefined;
      state = next;
      trigger.disabled = !state?.ready || !!state.turnId && !state.supportsSettings || sending;
      if (open() && (trigger.disabled || switched || changedProject)) menu.hidePopover();
      if (state?.ready && reloaded) load();
      // 流式回复每秒产生多次快照，模型不变时保留列表节点、键盘焦点和正在按下的选项。
      if (changed) draw();
    },
    receive(data) {
      loading = false;
      error = data.error || '';
      models = data.models;
      defaults = data.defaults ?? {};
      draw();
    },
  };
}
