import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chatFileLimit, threadTitleLimit, validChat, type ChatMessage, type ChatTranscript } from './protocol';
import { clientName, type Rpc, type ThreadResult, type WireItem, type WireTurn } from './rpc';
import type { Archive } from './chatArchive';
import { stageArchive } from './archiveStore';
import type { startOptions } from './settings';

function messageText(item: WireItem): ChatMessage[] {
  if (item.type === 'userMessage') {
    const text = (item.content ?? []).map(part => part.type === 'text' ? part.text :
      part.type === 'image' || part.type === 'localImage' ? '[图片]' : undefined).filter(Boolean).join('\n');
    return text.trim() ? [{ role: 'user', text }] : [];
  }
  if ((item.type === 'agentMessage' || item.type === 'plan') && item.text?.trim()) {
    const phase = item.phase === 'commentary' || item.phase === 'final_answer' ? item.phase : undefined;
    return [{ role: 'assistant', text: item.text, ...(phase && { phase }) }];
  }
  return [];
}

export async function* savedTurns(rpc: Rpc, threadId: string, deferImages: boolean) {
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: { data: WireTurn[]; nextCursor?: string | null } = await rpc.request('thread/turns/list',
      { threadId, cursor, sortDirection: 'desc', itemsView: 'full', deferImages, limit: deferImages ? 10 : 3 });
    for (const turn of page.data) {
      if (seen.has(turn.id)) continue;
      seen.add(turn.id);
      yield turn;
    }
    cursor = page.nextCursor ?? null;
    if (cursor && cursors.has(cursor)) throw new Error('历史记录分页重复，请刷新后重试。');
    if (cursor) cursors.add(cursor);
  } while (cursor);
}

export function exportTitle(name?: string) {
  return (name || '未命名会话').replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').trim().slice(0, threadTitleLimit) || '未命名会话';
}

/** 兼容仍连接到同一常驻服务的旧版宿主。 */
export async function exportChat(rpc: Rpc, threadId: string, name?: string): Promise<ChatTranscript> {
  const turns: ChatTranscript['turns'] = [];
  let size = 0;
  for await (const turn of savedTurns(rpc, threadId, true)) {
    const messages = (turn.items ?? []).flatMap(messageText);
    if (!messages.length) continue;
    size += Buffer.byteLength(JSON.stringify(messages));
    if (size > chatFileLimit) throw new Error('聊天记录超过 4 MiB，无法导出。');
    turns.push(messages);
  }
  const title = exportTitle(name);
  const chat = { title, turns: turns.reverse() };
  if (!validChat(chat)) throw new Error('没有可导出的用户消息，或聊天记录格式不受支持。');
  return chat;
}

/** 仅注入模型上下文不会生成可浏览的历史轮次。由 App Server 将临时的独立记录复制成新会话。
 * 使用 legacy 避免新线程依赖临时文件的分页索引。临时文件不进入 sessions，来源和所有 ID 均重新生成。
 */
function importSource(chat: ChatTranscript, id: string, cwd: string, archive?: Archive) {
  const timestamp = new Date().toISOString();
  const seconds = Math.floor(Date.now() / 1000);
  const lines: string[] = [];
  function add(type: string, payload: object) {
    lines.push(JSON.stringify({ timestamp, type, payload }));
  }
  add('session_meta', { id, timestamp, cwd, source: 'vscode', originator: clientName,
    cli_version: 'unknown', history_mode: 'legacy', thread_source: 'user' });
  for (const [index, turn] of chat.turns.entries()) {
    const turn_id = archive?.turns[index].id ?? randomUUID();
    const event = (type: string, data: object) => add('event_msg', { type, turn_id, ...data });
    event('task_started', { started_at: seconds, collaboration_mode_kind: 'default' });
    for (const { role, text, phase } of turn) {
      // 对话上下文和可见的历史各有一条记录，绝不展开导入对象或执行其中的命令。
      const user = role === 'user';
      add('response_item', { type: 'message', id: randomUUID(), role, phase,
        content: [{ type: user ? 'input_text' : 'output_text', text }] });
      if (user) event('user_message', { message: text, images: [], local_images: [], text_elements: [] });
      else event('agent_message', { message: text, phase });
    }
    event('task_complete', { started_at: seconds, completed_at: seconds, duration_ms: 0 });
  }
  return lines.join('\n') + '\n';
}

function context(archive: Archive): ChatTranscript {
  return { title: archive.title, turns: archive.turns.map(turn => turn.entries.flatMap((e): ChatMessage[] => {
    if (e.kind === 'user') {
      const text = [e.text, ...(e.pictures ?? []).map(() => '[图片]')].filter(Boolean).join('\n');
      return text.trim() ? [{ role: 'user', text }] : [];
    }
    if ((e.kind === 'assistant' || e.kind === 'plan') && e.text.trim())
      return [{ role: 'assistant', text: e.text, phase: e.phase === 'commentary' || e.phase === 'final_answer' ? e.phase : undefined }];
    return [];
  })) };
}

export async function importChat(rpc: Rpc, data: ChatTranscript | Archive, options: ReturnType<typeof startOptions>) {
  const archive = 'images' in data && data.images instanceof Map ? data : undefined;
  const chat = archive ? context(archive) : data as ChatTranscript;
  if (!rpc.codexHome || !archive && !validChat(chat)) throw new Error('无法导入此聊天记录。');
  const threadId = randomUUID();
  const path = join(rpc.codexHome, 'import-' + threadId + '.jsonl');
  const staged = archive && await stageArchive(rpc.codexHome, archive);
  try {
    const file = await open(path, 'wx', 0o600);
    try { await file.writeFile(importSource(chat, threadId, options.cwd, archive)); }
    finally { await file.close(); }
    const result = await rpc.request<ThreadResult>('thread/fork', { ...options, threadId, path, excludeTurns: true });
    if (!result.thread.id || result.thread.id === threadId || result.thread.cwd !== options.cwd)
      throw new Error('导入返回的会话或工程不匹配。');
    await staged?.commit(result.thread.id);
    return result;
  } finally {
    await staged?.discard();
    await rm(path, { force: true });
  }
}
