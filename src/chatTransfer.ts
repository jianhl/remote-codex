import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chatFileLimit, threadTitleLimit, validChat, type ChatMessage, type ChatTranscript } from './protocol';
import { clientName, type Rpc, type ThreadResult, type WireItem, type WireTurn } from './rpc';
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

/** 从完整记录分页读取，不使用已裁剪的工作台快照。只传递对话文本，不包含工具输出或 IDE 上下文。 */
export async function exportChat(rpc: Rpc, threadId: string, name?: string): Promise<ChatTranscript> {
  const turns: ChatTranscript['turns'] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let size = 0;
  do {
    const page: { data: WireTurn[]; nextCursor?: string | null } = await rpc.request('thread/turns/list',
      { threadId, cursor, sortDirection: 'desc', itemsView: 'full', deferImages: true, limit: 10 });
    for (const turn of page.data) {
      if (seen.has(turn.id)) continue;
      seen.add(turn.id);
      const messages = (turn.items ?? []).flatMap(messageText);
      if (!messages.length) continue;
      size += Buffer.byteLength(JSON.stringify(messages));
      if (size > chatFileLimit) throw new Error('聊天记录超过 4 MiB，无法导出。');
      turns.push(messages);
    }
    cursor = page.nextCursor ?? null;
    if (cursor && cursors.has(cursor)) throw new Error('历史记录分页重复，请刷新后重试。');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  const title = (name || '未命名会话').replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').trim().slice(0, threadTitleLimit);
  const chat = { title, turns: turns.reverse() };
  if (!validChat(chat)) throw new Error('没有可导出的用户消息，或聊天记录格式不受支持。');
  return chat;
}

/** 仅注入模型上下文不会生成可浏览的历史轮次。由 App Server 将临时的独立记录复制成新会话。
 * 使用 legacy 避免新线程依赖临时文件的分页索引。临时文件不进入 sessions，来源和所有 ID 均重新生成。
 */
function importSource(chat: ChatTranscript, id: string, cwd: string) {
  const timestamp = new Date().toISOString();
  const seconds = Math.floor(Date.now() / 1000);
  const lines: string[] = [];
  function add(type: string, payload: object) {
    lines.push(JSON.stringify({ timestamp, type, payload }));
  }
  add('session_meta', { id, timestamp, cwd, source: 'vscode', originator: clientName,
    cli_version: 'unknown', history_mode: 'legacy', thread_source: 'user' });
  for (const turn of chat.turns) {
    const turn_id = randomUUID();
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

export async function importChat(rpc: Rpc, chat: ChatTranscript, options: ReturnType<typeof startOptions>) {
  if (!rpc.codexHome || !validChat(chat)) throw new Error('无法导入此聊天记录。');
  const threadId = randomUUID();
  const path = join(rpc.codexHome, 'import-' + threadId + '.jsonl');
  const file = await open(path, 'wx', 0o600);
  try {
    try { await file.writeFile(importSource(chat, threadId, options.cwd)); }
    finally { await file.close(); }
    const result = await rpc.request<ThreadResult>('thread/fork', { ...options, threadId, path, excludeTurns: true });
    if (!result.thread.id || result.thread.id === threadId || result.thread.cwd !== options.cwd)
      throw new Error('导入返回的会话或工程不匹配。');
    return result;
  } finally { await rm(path, { force: true }); }
}
