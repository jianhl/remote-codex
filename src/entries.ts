import type { Entry, Task } from './protocol';
import type { WireItem, WireTurn } from './rpc';
import { pictureReferences } from './itemImages';

export function entrySize(e: Entry) {
  const output = e.output?.length ?? e.changes?.reduce((sum, c) => sum + c.diff.length, 0) ?? 0;
  return e.text.length + output + 100;
}

export function clipped(text: string, max = 48000) {
  return text.length > max ? '…（前文已折叠）\n' + text.slice(-max) : text;
}

/** 历史和实时事件共用同一套展示规则，防止重启后角色、命令输出或文件差异丢失。 */
export function entry(item: WireItem): Entry | undefined {
  const { id, status } = item;
  const pictures = pictureReferences(item);
  switch (item.type) {
    case 'userMessage': return { id, kind: 'user', clientId: item.clientId ?? undefined,
      startedAtMs: item.startedAtMs ?? undefined, text: (item.content ?? [])
      .filter(x => x.type === 'text').map(x => x.text).join('\n'), pictures };
    case 'agentMessage': return { id, kind: 'assistant', phase: item.phase, text: item.text ?? '',
      ...(item.questions?.length && { questions: item.questions }) };
    case 'plan': return { id, kind: 'plan', text: item.text ?? '' };
    case 'commandExecution': return {
      id, kind: 'command', text: item.command ?? '', status,
      output: item.aggregatedOutput ?? '',
    };
    case 'fileChange': {
      const changes = item.changes ?? [];
      const patch = changes.map(c => c.path + '\n' + c.diff).join('\n');
      return { id, kind: 'files', text: changes.map(c => c.path).join('\n'), status, output: patch, changes };
    }
    case 'mcpToolCall': return {
      id, kind: 'tool', status, text: [item.server, item.tool].filter(Boolean).join(' / '), pictures,
    };
    case 'imageView': return { id, kind: 'tool', text: '查看图片', pictures };
    case 'imageGeneration': return { id, kind: 'tool', text: '生成图片', status, pictures };
    case 'dynamicToolCall':
    case 'functionCallOutput':
      return pictures ? { id, kind: 'tool', text: item.tool ?? item.name ?? '工具图片', status, pictures } : undefined;
    default: return undefined; // 内部推理、元数据和未知类型不投递到视图
  }
}

export function upsert(task: Task, item: WireItem) {
  const next = entry(item);
  if (!next) return;
  let i = task.entries.findIndex(x => x.id === next.id);
  if (i < 0 && next.kind === 'user') {
    // 新版 App Server 会带回 clientId。旧版按原顺序消费等值的待接收消息，不能误合并两次相同的追加。
    i = task.entries.findIndex(x => x.status === 'queued' &&
      (next.clientId ? x.clientId === next.clientId : x.text === next.text));
  }
  if (i >= 0 && next.kind === 'user') {
    // 旧版回显可能没有提交标识和时间，保留它们供紧接着的下一次追加定位。
    next.clientId ??= task.entries[i].clientId;
    next.startedAtMs ??= task.entries[i].startedAtMs;
  }
  // completed 携带最终全文，替换增量拼出的临时版本，不能再次追加。
  if (i >= 0) task.entries[i] = next;
  else task.entries.push(next);
}

export function taskFrom(turn: WireTurn): Task {
  const task: Task = { id: turn.id, startedAt: turn.startedAt, completedAt: turn.completedAt,
    durationMs: turn.durationMs, status: turn.status, error: turn.error?.message, entries: [] };
  for (const item of turn.items ?? []) upsert(task, item);
  return task;
}
