// 打字时只发送一次问题令牌，草稿始终留在当前窗口，明确提交后才发送答案。
export function questionForm(request, { ordinary, canCancel, element, button, tool, icon, countdown, send, error }) {
  const box = element('section', undefined, 'approval question');
  box.dataset.token = request.token;
  const head = element('div', undefined, 'question-head');
  const position = element('small');
  const status = countdown(request);
  const title = element('span', '问题');
  const fold = tool('close', '收起问题', () => {
    const collapsed = box.classList.toggle('collapsed');
    fold.title = collapsed ? '展开问题' : '收起问题';
    fold.setAttribute('aria-label', fold.title);
    fold.setAttribute('aria-expanded', String(!collapsed));
    fold.replaceChildren(icon(collapsed ? 'expand' : 'close'));
  });
  fold.setAttribute('aria-expanded', 'true');
  head.append(icon('question'), title, position, element('span', undefined, 'grow'), status, fold);
  const body = element('div', undefined, 'question-body');
  const footer = element('div', undefined, 'question-footer');
  const actions = element('div', undefined, 'question-actions');
  const skip = button('跳过', () => submit(null), 'question-skip');
  const back = button('上一题', () => show(current - 1));
  const next = button('', advance, 'primary');
  const hint = element('small', '', 'voice-hint');
  hint.setAttribute('role', 'status');
  actions.append(back, skip, next);
  box.append(head, body, footer, hint);
  let current = 0;
  let pending = false;
  let latest = request;
  let editing = false;
  box.cancelTimeout = () => {
    if (!canCancel || pending || editing || latest.editing || !(latest.deadline || latest.choosing)) return;
    editing = true;
    updateStatus();
    send({ type: 'questionInput', token: request.token });
  };
  const pages = request.questions.map((question, i) => {
    const section = element('div', undefined, 'question-page');
    const prompt = element('div', question.question, 'question-title');
    const options = question.options || [];
    const list = element('div', undefined, 'choice-list');
    list.setAttribute('role', 'radiogroup');
    list.setAttribute('aria-label', question.question);
    const manual = element('div', undefined, 'question-manual');
    const field = element(question.isSecret ? 'input' : 'textarea');
    if (question.isSecret) field.type = 'password';
    else field.rows = 1;
    field.autocomplete = 'off';
    field.maxLength = 8000;
    field.placeholder = options.length ? '或自行撰写回复' : '撰写回复';
    field.setAttribute('aria-label', question.question + ' · 手动输入');
    // 服务端限定固定选项时必须按原始标签回传。
    const fixed = options.length && question.isOther === false;
    const pencil = tool('pencil', '手动输入', () => field.focus());
    manual.append(pencil, field);
    if (!question.isSecret) {
      const hintText = /Win/.test(navigator.platform) ? '按 Win + H 启动系统语音输入'
        : /Mac/.test(navigator.platform) ? '请使用 macOS 听写快捷键' : '请启动系统或输入法的语音输入';
      const mic = tool('mic', hintText, () => {
        field.focus();
        hint.textContent = hintText;
      });
      mic.className = 'question-mic';
      manual.append(mic);
    }
    if (!fixed) footer.append(manual);
    let touched = false;
    let answer = '';
    let draft = '';
    const buttons = options.map((option, index) => {
      const row = button('', () => select(option.label), 'choice');
      row.setAttribute('role', 'radio');
      const copy = element('span', undefined, 'choice-copy');
      copy.append(element('span', option.label, 'choice-label'));
      if (option.description) {
        if (!request.numbered) copy.append(element('small', option.description, 'choice-description'));
        row.title = option.description;
      }
      row.append(element('span', String(index + 1), 'choice-number'), copy,
        element('small', '推荐', 'choice-badge'), element('span', '✓', 'choice-check'));
      row.onkeydown = event => {
        if (event.key === 'Enter' && row.getAttribute('aria-checked') === 'true') {
          event.preventDefault();
          if (!event.repeat) advance();
          return;
        }
        const delta = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
        if (!delta) return;
        event.preventDefault();
        const target = (index + delta + options.length) % options.length;
        select(options[target].label);
        buttons[target].focus();
      };
      return row;
    });
    function select(value, source = 'choice') {
      if (pending) return;
      touched ||= source !== 'auto';
      answer = value;
      if (source !== 'input') field.value = '';
      const selected = options.findIndex(o => o.label === answer);
      buttons.forEach((row, n) => {
        row.setAttribute('aria-checked', String(selected === n));
        row.tabIndex = n === Math.max(0, selected) ? 0 : -1;
      });
      if (i === current) {
        next.disabled = !answer.trim();
        if (touched) {
          box.cancelTimeout();
          updateStatus();
        }
      }
    }
    select(request.defaultAnswers?.[i] && !request.autoSelect ? request.defaultAnswers[i] : '', 'auto');
    field.oninput = () => {
      draft = field.value;
      select(draft, 'input');
    };
    field.oncompositionstart = box.cancelTimeout;
    field.onfocus = () => {
      if (!field.value && draft) {
        field.value = draft;
        select(draft, 'input');
      }
    };
    field.onblur = () => { hint.textContent = ''; };
    field.onkeydown = event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        advance();
      }
    };
    list.append(...buttons);
    section.append(prompt);
    if (options.length) section.append(list);
    body.append(section);

    // 只给当前回复的原始列表添加编号按钮。保留正文、代码、链接和复制操作的原有节点。
    if (ordinary && request.numbered && request.questions.length === 1) {
      const original = buttons.map(row => [...row.children]);
      box.bindReplyList = target => {
        const inline = target?.children.length === buttons.length;
        box.classList.toggle('inline-reply', inline);
        title.textContent = inline ? '点击正文选择' : '问题';
        body.hidden = inline;
        if (!inline) {
          buttons.forEach((row, n) => {
            row.removeAttribute('aria-label');
            row.replaceChildren(...original[n]);
          });
          list.append(...buttons);
          return;
        }
        target.classList.add('reply-options');
        target.setAttribute('role', 'radiogroup');
        target.setAttribute('aria-label', question.question);
        buttons.forEach((row, n) => {
          const item = target.children[n];
          row.textContent = (n + 1) + '.';
          row.setAttribute('aria-label', row.textContent + ' ' + item.textContent.trim());
          item.prepend(row);
          item.onclick = event => {
            if (event.target.closest('a, button, .picture, pre') || !window.getSelection().isCollapsed) return;
            row.click();
          };
        });
      };
    }
    return { section, manual, buttons, value: () => answer, touched: () => touched,
      focus: () => (buttons.find(b => !b.tabIndex) ?? field).focus(),
      suggest(value) {
        if (!touched && !editing && value) select(value, 'auto');
        buttons.forEach((row, n) => row.classList.toggle('suggested', latest.autoSelectMode !== 'first' && value === options[n].label));
      } };
  });
  footer.append(actions);

  function updateStatus() {
    const page = pages[current];
    delete status.dataset.deadline;
    if (editing || latest.editing) {
      status.textContent = '已取消倒计时，等待回答';
    } else if (ordinary && page.touched()) {
      const n = page.buttons.findIndex(b => b.getAttribute('aria-checked') === 'true');
      status.textContent = n >= 0 ? '已选中第 ' + (n + 1) + ' 项' : page.value().trim() ? '手动回复' : '';
    } else if (latest.deadline) {
      status.dataset.deadline = latest.deadline;
      status.dataset.label = latest.defaultLabel;
    } else {
      status.textContent = latest.choosing ? 'ChatGPT 正在选择…' : latest.note || '';
    }
  }
  function show(index, focus = true) {
    current = index;
    pages.forEach((page, i) => { page.section.hidden = page.manual.hidden = i !== index; });
    position.textContent = pages.length > 1 ? (index + 1) + ' / ' + pages.length : '';
    back.hidden = index === 0;
    next.textContent = index < pages.length - 1 ? '下一题' : '发送';
    next.disabled = pending || !pages[index].value().trim();
    updateStatus();
    body.scrollTop = 0;
    if (focus) pages[index].focus();
  }
  function advance() {
    if (next.disabled) return;
    error('');
    if (current < pages.length - 1) return show(current + 1);
    const answers = pages.map(page => page.value());
    if (answers.join('').length > 32000) return error('回答过长，请精简后再提交。');
    submit(answers);
  }
  function submit(answers) {
    if (pending) return;
    pending = true;
    for (const b of box.querySelectorAll('button')) b.disabled = true;
    pages.forEach(page => page.buttons.forEach(b => { b.disabled = true; }));
    error('');
    send({ type: ordinary ? 'reply' : 'answer', token: request.token, answers });
  }
  box.retryQuestion = () => {
    pending = false;
    pages.forEach(page => page.buttons.forEach(b => { b.disabled = false; }));
    next.disabled = !pages[current].value().trim();
  };
  box.updateQuestion = data => {
    latest = data;
    if (data.editing) editing = false; // 后台已确认取消，后续按服务端的会话可见性更新。
    if (data.suggested) pages.forEach((page, i) => page.suggest(data.suggested[i]));
    updateStatus();
  };
  show(0, false);
  box.updateQuestion(request);
  return box;
}
