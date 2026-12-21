/** 只渲染后台核对过的字段。值只在当前窗口内保存，正文、选项和链接均作为纯文本显示。 */
export function formControls(box, request, { element, button, send }) {
  const { token, form } = request;
  box.classList.add('elicitation');
  if (form.url) box.append(element('pre', form.url),
    button('在浏览器打开', () => send({ type: 'openElicitation', token })));
  const inputs = (form.fields ?? []).map(f => {
    const label = element('label', f.title + (f.required ? ' *' : ''));
    if (f.description) label.append(element('small', f.description));
    const choices = f.type === 'boolean' ? [{ value: true, label: '是' }, { value: false, label: '否' }] : f.choices;
    const field = element(choices ? 'select' : 'input');
    field.autocomplete = 'off';
    field.required = f.required;
    field.setAttribute('aria-label', f.title);
    label.append(field);
    box.append(label);
    if (choices) {
      field.multiple = f.type === 'array';
      if (!field.multiple) field.add(new Option('请选择', ''));
      choices.forEach(({ value, label }, i) => {
        const selected = field.multiple ? f.initial?.includes(value) : f.initial === value;
        field.add(new Option(label, String(i), false, !!selected));
      });
      return { field, read() {
        if (field.multiple) {
          const values = Array.from(field.selectedOptions, option => choices[option.value].value);
          return values.length || f.required ? values : null;
        }
        return field.value === '' ? null : choices[field.value].value;
      } };
    }
    field.type = f.type !== 'string' ? 'number' : f.format === 'date' ? 'date'
      : f.format === 'email' ? 'email' : f.format === 'uri' ? 'url' : 'text';
    if (f.type === 'string') {
      if (f.min !== undefined) field.minLength = f.min;
      if (f.max !== undefined) field.maxLength = f.max;
      if (f.format === 'date-time') field.placeholder = '2026-01-01T12:00:00+08:00';
    } else {
      field.step = f.type === 'integer' ? '1' : 'any';
      if (f.min !== undefined) field.min = f.min;
      if (f.max !== undefined) field.max = f.max;
    }
    field.value = f.initial ?? '';
    return { field, read: () => field.value === '' ? null : f.type === 'string' ? field.value : field.valueAsNumber };
  });
  const actions = element('div', undefined, 'form-actions');
  function respond(action) {
    if (action === 'accept' && inputs.some(({ field }) => !field.reportValidity())) return;
    for (const b of actions.querySelectorAll('button')) b.disabled = true;
    send({ type: 'elicit', token, action, ...(action === 'accept' && { values: inputs.map(i => i.read()) }) });
  }
  actions.append(button('取消', () => respond('cancel')), button('拒绝', () => respond('decline')));
  if (!form.officialOnly) actions.append(button(form.url ? '已完成' : '确认提交', () => respond('accept'), 'primary'));
  box.append(actions);
}
