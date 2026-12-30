import { randomUUID } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import { firstOption, type BackgroundModel } from './backgroundModel';
import type { AutoSelectMode, Entry, Question, ReplyCard, State } from './protocol';

const md = new MarkdownIt();
const asks = /请(?:直接)?选(?:择)?|你(?:想|要|希望|倾向|更喜欢|会选).{0,36}[？?]|选哪|哪(?:一)?(?:个|项|种|步|条|边|套|部分).{0,36}(?:[？?]|告诉我|回复|优先|开始|继续)|告诉我.{0,28}哪|回复.{0,12}(?:序号|编号|数字)|\b(?:please (?:pick|choose|select)|which (?:one|option|step)|what would you prefer)\b/i;

/** 只认最后一条明确提问的普通回复。代码、引用、嵌套列表和纯操作说明都不能启动倒计时。 */
export function replyOptions(entry: Entry): Pick<ReplyCard, 'questions' | 'numbered'> | undefined {
  if (entry.kind !== 'assistant' || entry.phase === 'commentary') return;
  if (entry.questions?.length && entry.questions.length <= 32) {
    const questions = entry.questions.map(({ title, options }, i) => ({
      id: String(i), header: '', question: title, isOther: true, isSecret: false,
      options: options?.map(label => ({ label, description: '' })) ?? null,
    }));
    return { questions, numbered: false };
  }
  const text = entry.text;
  if (!asks.test(text) || !/^ {0,3}(?:1[.)]|[-+*])\s+/m.test(text)) return;
  const tokens = md.parse(text, {});
  const lists = tokens.filter(t => t.type === 'ordered_list_open' || t.type === 'bullet_list_open');
  if (lists.length !== 1 || lists[0].level !== 0 || lists[0].attrGet('start')) return;
  const prompt = tokens.filter(t => t.type === 'inline' && t.level === 1)
    .map(t => t.children?.filter(c => c.type === 'text').map(c => c.content).join(''))
    .find(line => line && asks.test(line));
  if (!prompt) return;
  const rows = tokens.filter(t => t.type === 'inline' && t.level === 3);
  if (rows.length < 2 || rows.length > 8 || tokens.filter(t => t.type === 'list_item_open').length !== rows.length) return;
  const options = rows.map(row => {
    // 提取可见文字，链接保留在原消息，回复候选中没有网址和 Markdown 控制符。
    const plain = row.children?.map(c => c.type === 'text' || c.type === 'code_inline' ? c.content : '').join('').trim() ?? '';
    const action = plain.match(/(?:请点(?:击)?|请先|请)\s*([^，。；！\n]+)/)?.[1];
    const label = (action ?? plain.split(/[，。；：\n]/)[0]).trim() || plain;
    return { label: label.length > 50 ? label.slice(0, 49) + '…' : label,
      description: label === plain ? '' : plain.slice(0, 180) };
  });
  if (options.some(o => !o.label) || new Set(options.map(o => o.label)).size !== options.length) return;
  const question: Question = { id: 'choice', header: '', question: /[？?]$/.test(prompt) && prompt.length <= 120
    ? prompt : '接下来先处理哪一项？',
    options, isOther: true, isSecret: false };
  return { questions: [question], numbered: true };
}

/** 一条已结束的普通消息没有待回复的 RPC。超时只选中选项，用户确认后才开始下一轮。 */
export class Replies {
  private readonly jobs = new WeakMap<State, { timer: NodeJS.Timeout; controller: AbortController }>();

  constructor(private readonly model: BackgroundModel, private readonly changed: () => void) {}

  private cancel(s: State) {
    const job = this.jobs.get(s);
    if (job) {
      clearTimeout(job.timer);
      job.controller.abort();
      this.jobs.delete(s);
    }
  }

  clear(s: State) {
    this.cancel(s);
    s.replyCard = undefined;
  }

  edit(s: State, token: string) {
    const card = s.replyCard;
    if (card?.token !== token || !this.jobs.has(s)) return;
    this.cancel(s);
    card.deadline = undefined;
    card.choosing = false;
    card.editing = true;
  }

  private selectFirst(s: State, card: ReplyCard) {
    this.cancel(s);
    card.deadline = undefined;
    card.choosing = false;
    card.editing = false;
    card.autoSelectMode = 'first';
    card.suggested = card.questions.map(firstOption);
    card.note = card.questions.length === 1 ? '已选中第 1 项，确认后发送' : '已选中各选择题的首项，确认后发送';
    this.changed();
  }

  unattended(s: State) {
    const card = s.replyCard;
    if (card && (this.jobs.has(s) || card.editing)) this.selectFirst(s, card);
  }

  show(s: State, timeout?: { delay: number; mode: AutoSelectMode }) {
    const task = s.tasks.at(-1);
    if (s.turnId || task?.status !== 'completed' || s.replyCard?.turnId === task.id) return;
    this.clear(s);
    const last = task.entries.at(-1);
    const data = last && replyOptions(last);
    if (!data) return;
    const card: ReplyCard = { ...data, token: randomUUID(), turnId: task.id };
    s.replyCard = card;
    // 查看历史不启动倒计时。新问题沿用本次显示时的设置。
    if (!timeout || !card.questions.some(firstOption)) return;
    if (!timeout.delay) return this.selectFirst(s, card);
    card.autoSelectMode = timeout.mode;
    card.deadline = Date.now() + timeout.delay;
    card.defaultLabel = timeout.mode === 'first' ? '自动选中第 1 项' : '由 ChatGPT 推荐，确认后发送';
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      if (s.replyCard !== card) return;
      card.deadline = undefined;
      if (timeout.mode === 'first') return this.selectFirst(s, card);
      card.choosing = true;
      this.changed();
      const choices = await this.model.choose(s, card.questions, controller.signal, 'suggest').catch(() => undefined);
      if (s.replyCard !== card || controller.signal.aborted) return;
      this.jobs.delete(s);
      card.choosing = false;
      card.suggested = choices;
      card.note = choices?.some(Boolean) ? 'ChatGPT 已推荐，确认后发送' : '请自行选择或输入回答';
      this.changed();
    }, timeout.delay);
    timer.unref();
    this.jobs.set(s, { timer, controller });
  }

  response(s: State, token: string, answers: string[] | null) {
    const card = s.replyCard;
    if (card?.token !== token || s.turnId || s.tasks.at(-1)?.id !== card.turnId)
      throw new Error('问题已处理或会话已切换，请检查当前消息。');
    if (answers === null) return this.clear(s);
    if (answers.length !== card.questions.length || answers.some(a => !a.trim())) throw new Error('请逐一回答问题');
    if (card.numbered) {
      const index = card.questions[0].options!.findIndex(o => o.label === answers[0]);
      if (index >= 0) return '请先处理上面第 ' + (index + 1) + ' 项。';
    }
    const text = answers.length === 1 ? answers[0] : answers.map((a, i) => (i + 1) + '. ' + a).join('\n');
    if (text.length > 32000) throw new Error('回答过长，请精简后再提交。');
    return text;
  }
}
