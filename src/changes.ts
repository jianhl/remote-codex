import type { Entry, FileChange, Task } from './protocol';

/** 旧服务把文件名和补丁拼成一段文本。按已知的路径顺序拆分，绝不把补丁内的任意行当路径。
 * 未提供 kind 的纯正文无法区分新增和删除，保留原始预览，不猜测修改方向。
 */
export function changesOf(entry: Entry): FileChange[] {
  if (entry.kind !== 'files') return [];
  if (entry.changes?.length) return entry.changes;
  const output = entry.output ?? '';
  const paths = entry.text.split('\n').filter(Boolean);
  if (!paths.length) return [];
  const broken = () => [{ path: entry.text, diff: output, truncated: true }];
  if (output.startsWith('…（前文已折叠）')) return broken();
  const changes: FileChange[] = [];
  let offset = 0;
  for (const [i, path] of paths.entries()) {
    if (!output.startsWith(path + '\n', offset)) return broken();
    offset += path.length + 1;
    const end = i + 1 === paths.length ? output.length : output.indexOf('\n' + paths[i + 1] + '\n', offset);
    if (end < 0) return broken();
    changes.push({ path, diff: output.slice(offset, end) });
    offset = end + 1;
  }
  return changes;
}

/** 对比请求只引用已有的事件，浏览器和宿主各自由同一批记录生成索引。 */
export function editsIn(task: Task) {
  return task.entries.flatMap(entry => changesOf(entry).map((change, index) => ({
    turnId: task.id, entryId: entry.id, index, change, status: entry.status, ...(entry.archived && { archived: true }),
  })));
}
export type Edit = ReturnType<typeof editsIn>[number];

export function destination(change: FileChange) {
  return change.kind?.type === 'update' && change.kind.move_path || change.path;
}

/** 新增/删除正文里的 +、- 是代码的一部分。只有统一差异的区块内容才按前缀计数。 */
export function displayLines(change: FileChange) {
  const kind = change.kind?.type;
  const raw = change.diff.replace(/\r\n/g, '\n').split('\n');
  if (!raw.at(-1)) raw.pop();
  let inHunk = false;
  return raw.map(line => {
    if (!change.truncated && kind === 'add') return { text: '+' + line, mark: '+' };
    if (!change.truncated && kind === 'delete') return { text: '-' + line, mark: '-' };
    if (line.startsWith('@@ ')) inHunk = true;
    const mark = inHunk && /^[+-]/.test(line) ? line[0] : '';
    return { text: line, mark };
  });
}

/** 汇总当前会话里已经写入的编辑。文件按路径去重，改名后沿用同一个文件，增删按每次编辑累计。 */
export function changeSummary(tasks: Task[], cwd: string) {
  const edits: Edit[] = [];
  const files = new Set<string>();
  const base = cwd.replaceAll('\\', '/').replace(/\/$/, '') + '/';
  const relative = (path: string) => {
    const name = path.replaceAll('\\', '/');
    return name.startsWith(base) ? name.slice(base.length) : name.replace(/^\.\//, '');
  };
  let added = 0, removed = 0, incomplete = false;
  for (const task of tasks) {
    for (const edit of editsIn(task)) {
      if ((edit.status ?? task.status) !== 'completed') continue;
      const { change } = edit;
      const target = relative(destination(change));
      const source = relative(change.path);
      if (target !== source) files.delete(source);
      files.add(target);
      edits.push(edit);
      if (change.truncated) { incomplete = true; continue; }
      for (const line of displayLines(change)) {
        if (line.mark === '+') added++;
        if (line.mark === '-') removed++;
      }
    }
  }
  return { edits, files: files.size, added, removed, incomplete };
}
