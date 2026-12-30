import { basename, extname } from 'node:path';
import { chatFileLimit, threadTitleLimit, validChat, type ChatTranscript } from './protocol';

const sizeError = '聊天记录超过 4 MiB，无法导入或导出。';

export function suggestedFileName(title: string) {
  // 仅生成文件名，标题不能携带路径、Windows 设备名或文件扩展名覆盖。
  let name = Array.from(title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')).slice(0, 60).join('').trim().replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = '_' + name;
  return (name || 'Remote Codex') + '.rcchat';
}

function format(path: string) {
  const ext = extname(path).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (ext === '.json') return 'json';
  throw new Error('请使用 Markdown（.md、.markdown）或 JSON（.json）文件。');
}

function markdown(chat: ChatTranscript) {
  const blocks = ['# ' + chat.title];
  for (const turn of chat.turns) {
    turn.forEach(({ role, text, phase }, index) => {
      const marker = (index ? 'message' : 'turn') + (phase ? ' ' + phase : '');
      // 正文可能包含同名标题、代码块甚至另一份导出文件。只转义标记行，保留 Markdown 原文。
      const body = text.replace(/^(\\*)<!-- remote-codex:/gm, '\\$&');
      blocks.push('<!-- remote-codex:' + marker + ' -->\n## ' + (role === 'user' ? '用户' : 'Codex') + '\n\n' + body);
    });
  }
  return blocks.join('\n\n') + '\n';
}

function readMarkdown(source: string, path: string): ChatTranscript {
  const text = source.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  const parts = text.split(/\n\n<!-- remote-codex:(turn|message)(?: (commentary|final_answer))? -->\n## (用户|Codex)\n\n/);
  const heading = /^# (.+)$/m.exec(parts[0])?.[1].trim();
  if (parts.length === 1 && !/^<!-- remote-codex:/m.test(text)) {
    // 普通 Markdown 作为单条历史文本，不猜测正文中哪些标题属于发言人。
    return { title: (heading || basename(path, extname(path))).slice(0, threadTitleLimit),
      turns: [[{ role: 'user', text }]] };
  }
  if (!heading || parts[0] !== '# ' + heading || parts[1] !== 'turn') throw new Error('Markdown 聊天记录的标题或分隔标记无效。');
  const turns: ChatTranscript['turns'] = [];
  for (let i = 1; i < parts.length; i += 4) {
    if (parts[i] === 'turn') turns.push([]);
    const phase = parts[i + 1];
    const body = parts[i + 3];
    if (/^<!-- remote-codex:/m.test(body)) throw new Error('Markdown 聊天记录的分隔标记不完整。');
    turns.at(-1)!.push({ role: parts[i + 2] === '用户' ? 'user' : 'assistant',
      text: body.replace(/^\\(\\*<!-- remote-codex:)/gm, '$1'),
      ...(phase === 'commentary' || phase === 'final_answer' ? { phase } : {}) });
  }
  return { title: heading, turns };
}

export function encodeChat(chat: ChatTranscript, path: string) {
  const text = format(path) === 'json' ? JSON.stringify({ version: 1, ...chat }, null, 2) + '\n' : markdown(chat);
  const bytes = Buffer.from(text);
  if (bytes.length > chatFileLimit) throw new Error(sizeError);
  return bytes;
}

export function decodeChat(bytes: Uint8Array, path: string): ChatTranscript {
  if (bytes.length > chatFileLimit) throw new Error(sizeError);
  let source: string;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('请使用 UTF-8 编码的聊天记录。'); }
  let chat: unknown;
  if (format(path) === 'markdown') chat = readMarkdown(source, path);
  else {
    let data;
    try { data = JSON.parse(source); }
    catch { throw new Error('无法解析 JSON 聊天记录。'); }
    if (data?.version !== 1) throw new Error('不支持此 JSON 聊天记录版本。');
    chat = { title: data.title, turns: data.turns };
  }
  if (!validChat(chat)) throw new Error('聊天记录无效，请检查标题、发言人和消息正文。');
  // 再次构造白名单字段，导入文件中其他数据不会离开宿主。转义后的单行也须能通过中转。
  const clean = { title: chat.title.trim(), turns: chat.turns.map(turn => turn.map(({ role, text, phase }) =>
    ({ role, text, ...(phase && { phase }) }))) };
  if (Buffer.byteLength(JSON.stringify(clean)) > chatFileLimit) throw new Error(sizeError);
  return clean;
}
