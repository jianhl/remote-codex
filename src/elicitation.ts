import type { Params } from './rpc';

type Choice = { value: string; label: string };
export type FieldValue = string | string[] | number | boolean | null;
export interface Field {
  key: string;
  title: string;
  description?: string;
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array';
  required: boolean;
  choices?: Choice[];
  min?: number;
  max?: number;
  format?: string;
  initial?: FieldValue;
}
export interface Elicitation {
  fields?: Field[];
  url?: string;
  // 不能用普通表单替代原生身份验证、浏览器授权或未知的专用控件。
  officialOnly?: boolean;
}
export type FormAction = {
  type: 'elicit'; token: string; action: 'accept' | 'decline' | 'cancel'; values?: FieldValue[];
};

function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}
function strings(x: unknown): x is string[] {
  return Array.isArray(x) && x.every(v => typeof v === 'string');
}

function choices(schema: Record<string, unknown>) {
  const options = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(options) && options.every(o =>
    record(o) && typeof o.const === 'string' && typeof o.title === 'string'))
    return options.map(o => ({ value: o.const as string, label: o.title as string }));
  const names = schema.enumNames;
  if (strings(schema.enum)) return schema.enum.map((value, i) => ({
    value, label: strings(names) && names[i] || value,
  }));
}

/** 只将支持的 MCP 字段投递给网页。网页按序号回送值，字段名和原始请求 ID 始终由服务掌握。
 * 未知结构整体交给官方客户端，防止跳过用户本应看到的授权条件或必填字段。 */
function form(schema: unknown): Field[] | undefined {
  if (!record(schema) || schema.type !== 'object' || !record(schema.properties)) return;
  const required = schema.required ?? [];
  const properties = schema.properties;
  if (!strings(required) || required.some(k => !Object.hasOwn(properties, k)) ||
    Object.keys(properties).length > 64 || JSON.stringify(schema).length > 128000) return;
  const fields: Field[] = [];
  for (const [key, p] of Object.entries(properties)) {
    if (!record(p) || !key || ['__proto__', 'prototype', 'constructor'].includes(key)) return;
    const type = p.type;
    if (type !== 'string' && type !== 'integer' && type !== 'number' && type !== 'boolean' && type !== 'array') return;
    const f: Field = { key, type, required: required.includes(key),
      title: typeof p.title === 'string' && p.title || key,
      description: typeof p.description === 'string' ? p.description : undefined };
    if (type === 'array' || p.enum || p.oneOf || p.anyOf) {
      f.choices = type === 'array' ? record(p.items) && choices(p.items) || undefined : choices(p);
      if (!f.choices?.length || f.choices.length > 512 || (type !== 'string' && type !== 'array')) return;
    }
    if (p.format !== undefined) {
      if (type !== 'string' || typeof p.format !== 'string' || !['email', 'uri', 'date', 'date-time'].includes(p.format)) return;
      f.format = p.format;
    }
    // 不将不支持的约束当作普通文本。负长度等非法限制还会导致 Webview 的原生控件中断渲染。
    if (['pattern', 'allOf', 'not', '$ref', 'const', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']
      .some(k => Object.hasOwn(p, k))) return;
    const count = type === 'string' || type === 'array';
    const lo = type === 'array' ? p.minItems : type === 'string' ? p.minLength : p.minimum;
    const hi = type === 'array' ? p.maxItems : type === 'string' ? p.maxLength : p.maximum;
    const bound = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
      && (!count || (Number.isSafeInteger(v) && v >= 0 && v <= 2147483647));
    if (lo !== undefined) { if (!bound(lo)) return; f.min = lo; }
    if (hi !== undefined) { if (!bound(hi)) return; f.max = hi; }
    if (f.min !== undefined && f.max !== undefined && f.min > f.max) return;
    if (p.default !== undefined && validValue(f, p.default)) f.initial = p.default;
    fields.push(f);
  }
  return fields;
}

export function elicitation(params: Params): Elicitation {
  // 不下发 challenge、认证凭据及服务端元数据。链接只有明确点击后才由扩展宿主打开。
  if (params.mode === 'url' && params.url && params.url.length <= 8192) {
    try {
      const url = new URL(params.url);
      if (url.protocol === 'https:' && !url.username && !url.password) return { url: url.href };
    } catch { /* 无效链接不允许确认。 */ }
  }
  const meta = params._meta;
  if (['form', 'openai/form', 'openaiForm'].includes(params.mode ?? '') &&
    !(record(meta) && ('codex_approval_kind' in meta || 'openai/elicitation' in meta))) {
    const fields = form(params.requestedSchema);
    if (fields) return { fields };
  }
  return { officialOnly: true };
}

function validValue(f: Field, value: unknown): value is FieldValue {
  const inRange = (n: number) => (f.min === undefined || n >= f.min) && (f.max === undefined || n <= f.max);
  const offered = (x: string) => !f.choices || f.choices.some(c => c.value === x);
  switch (f.type) {
    case 'boolean': return typeof value === 'boolean';
    case 'integer':
    case 'number': return typeof value === 'number' && Number.isFinite(value) && inRange(value)
      && (f.type !== 'integer' || Number.isSafeInteger(value));
    case 'array': return strings(value) && new Set(value).size === value.length && inRange(value.length)
      && value.every(offered);
    case 'string':
      if (typeof value !== 'string' || !inRange([...value].length) || !offered(value)) return false;
      if (f.format === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
      if (f.format === 'uri') return URL.canParse(value);
      if (f.format === 'date') return /^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(Date.parse(value))
        && new Date(value).toISOString().startsWith(value);
      if (f.format === 'date-time') return value.includes('T') && Number.isFinite(Date.parse(value));
      return true;
  }
}

export function formResult(request: Elicitation, action: FormAction['action'], values?: FieldValue[]) {
  if (action !== 'accept') return { action, content: null, _meta: null };
  if (request.officialOnly) throw new Error('请在官方 Codex 侧栏完成这项请求。');
  if (request.url) return { action, content: null, _meta: null };
  const fields = request.fields;
  if (!fields || !values || values.length !== fields.length) throw new Error('表单字段数量不一致。');
  const content = Object.fromEntries(fields.flatMap((f, i) => {
    const value = values[i];
    if (value === null && !f.required) return [];
    if (!validValue(f, value)) throw new Error('请检查字段「' + f.title + '」的值。');
    return [[f.key, value]];
  }));
  return { action, content, _meta: null };
}
