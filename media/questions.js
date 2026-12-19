// 工具提问与普通回复共用卡片。只有发送或跳过时才发消息，各窗口的手写内容相互独立。
export function questionForm(request, { ordinary, element, button, tool, icon, countdown, send, error }) {
  const box = element('section', undefined, 'approval question');
  box.dataset.token = request.token;
  const head = element('div', undefined, 'question-head');
  const position = element('small');
  const status = countdown(request);
  const fold = tool('close', '收起问题', () => {
    const collapsed = box.classList.toggle('collapsed');
    fold.title = collapsed ? '展开问题' : '收起问题';
    fold.setAttribute('aria-label', fold.title);
    fold.setAttribute('aria-expanded', String(!collapsed));
    fold.replaceChildren(icon(collapsed ? 'expand' : 'close'));
  });
  fold.setAttribute('aria-expanded', 'true');
  head.append(icon('question'), element('span', '问题'), position, element('span', undefined, 'grow'), status, fold);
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
      touched ||= source !== 'model';
      answer = value;
      if (source !== 'input') field.value = '';
      const selected = options.findIndex(o => o.label === answer);
      buttons.forEach((row, n) => {
        row.setAttribute('aria-checked', String(selected === n));
        row.tabIndex = n === Math.max(0, selected) ? 0 : -1;
      });
      if (i === current) next.disabled = pending || !answer.trim();
    }
    select(request.defaultAnswers?.[i] && !request.autoSelect ? request.defaultAnswers[i] : '', 'model');
    field.oninput = () => {
      draft = field.value;
      select(draft, 'input');
    };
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
    return { section, manual, value: () => answer, focus: () => (buttons.find(b => !b.tabIndex) ?? field).focus(),
      suggest(value) {
        if (!touched && value) select(value, 'model');
        buttons.forEach((row, n) => row.classList.toggle('suggested', value === options[n].label));
      } };
  });
  footer.append(actions);

  function show(index, focus = true) {
    current = index;
    pages.forEach((page, i) => { page.section.hidden = page.manual.hidden = i !== index; });
    position.textContent = pages.length > 1 ? (index + 1) + ' / ' + pages.length : '';
    back.hidden = index === 0;
    next.textContent = index < pages.length - 1 ? '下一题' : '发送';
    next.disabled = pending || !pages[index].value().trim();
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
    error('');
    send({ type: ordinary ? 'reply' : 'answer', token: request.token, answers });
  }
  box.retryQuestion = () => {
    pending = false;
    next.disabled = !pages[current].value().trim();
  };
  box.updateQuestion = data => {
    if (data.deadline) return;
    delete status.dataset.deadline;
    status.textContent = data.choosing ? 'ChatGPT 正在选择…' : data.note || '';
    if (data.suggested) pages.forEach((page, i) => page.suggest(data.suggested[i]));
  };
  show(0, false);
  box.updateQuestion(request);
  return box;
}
