import type { Answer, Entry, Task } from './protocol';

/** 两批记录均按从早到晚排序。重叠时保留较新的内容和原来的位置。 */
function merge<T extends { id: string }>(earlier: readonly T[], later: readonly T[]) {
  const records = new Map(earlier.map(record => [record.id, record]));
  for (const record of later) records.set(record.id, record);
  return [...records.values()];
}

/** 宿主和视图按同一顺序合并，保证图片和文件变更指向已展示的那条记录。 */
export class HistoryPages {
  private turns: Task[] = [];
  private entries = new Map<string, Entry[]>();

  constructor(readonly threadId: string) {}

  track(turnId: string) {
    if (!this.entries.has(turnId)) this.entries.set(turnId, []);
  }

  add(page: Extract<Answer, { type: 'turnHistory' | 'entryHistory' }>, current: Task[]) {
    if (page.type === 'turnHistory') {
      // 实时快照移出旧记录后，可能需要从头翻页。重叠部分不能移到当前记录的前面。
      const known = new Set([...this.turns, ...current].map(t => t.id));
      const added = page.tasks.filter(t => !known.has(t.id));
      this.turns = merge(added, this.turns);
      return added.length;
    }
    const previous = this.entries.get(page.turnId) ?? [];
    const entries = merge(page.entries, previous);
    this.entries.set(page.turnId, entries);
    return entries.length - previous.length;
  }

  // 已在翻页时，实时快照的起点仍会向前移动。保留刚移出的部分，以免两个游标之间出现空洞。
  advance(previous: Task[], current: Task[]) {
    if (!previous.length || !current.length) return;
    if (previous[0].id !== current[0].id) {
      const start = previous.findIndex(t => t.id === current[0].id);
      this.turns = merge(this.turns, start < 0 ? previous : previous.slice(0, start));
    }
    const task = current[0];
    if (!task.earlierEntries || !this.entries.has(task.id)) return;
    const prior = previous.find(t => t.id === task.id)?.entries;
    if (!prior?.length || prior[0].id === task.entries[0]?.id) return;
    const first = prior.findIndex(e => e.id === task.entries[0]?.id);
    this.entries.set(task.id, merge(this.entries.get(task.id)!, first < 0 ? prior : prior.slice(0, first)));
  }

  tasks(current: Task[]) {
    const turns = this.turns.length ? merge(this.turns, current) : current;
    if (!this.entries.size) return turns;
    return turns.map(task => {
      const previous = this.entries.get(task.id);
      return previous?.length ? { ...task, entries: merge(previous, task.entries) } : task;
    });
  }
}
