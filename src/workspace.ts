import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import type { Uri, WorkspaceFolder } from 'vscode';

export interface WorkspaceScope {
  id: string;
  name: string;
  roots: string[];
  file?: string;
  windowHost?: string;
}

export function workspaceId(path: string) {
  return 'workspace:' + createHash('sha256').update(path).digest('hex').slice(0, 24);
}

export function directory(path: string) {
  if (!isAbsolute(path)) throw new Error('工程目录必须使用绝对路径。');
  const actual = process.platform === 'win32' ? realpathSync.native(path) : realpathSync(path);
  if (!statSync(actual).isDirectory()) throw new Error('工程目录无效。');
  return actual;
}

export function resolveWorkspace(scope: WorkspaceScope): WorkspaceScope {
  if (!scope || !/^workspace:[a-f0-9]{24}$/.test(scope.id) || typeof scope.name !== 'string' ||
    !Array.isArray(scope.roots) || !scope.roots.length || !scope.roots.every(root => typeof root === 'string'))
    throw new Error('工作区配置无效。');
  return { ...scope, roots: scope.roots.map(directory) };
}

export function pathInRoot(root: string, file: string, remote = false) {
  const path = remote ? posix.relative(root, file) : relative(root, file);
  const separator = remote ? '/' : sep;
  if (!path || (remote ? posix.isAbsolute(path) : isAbsolute(path)) ||
    path === '..' || path.startsWith('..' + separator)) return;
  return path.split(separator).join('/');
}

type ProjectLocation = { cwd: string; workspace?: WorkspaceScope };
export function sameProject(a: ProjectLocation, b: ProjectLocation) {
  return a.workspace || b.workspace ? a.workspace?.id === b.workspace?.id : a.cwd === b.cwd;
}

/** 标准插件没有 Remote Codex 的工作区索引。按当前窗口的实际根目录发现 VS Code 会话，
 * 不覆盖已有的工作区绑定，也不把同名前缀目录、子目录或其他工作区的根作为授权依据。 */
export function threadWorkspace(thread: { id: string; cwd: string; source?: string },
  owners: ReadonlyMap<string, WorkspaceScope>, current?: WorkspaceScope) {
  return owners.get(thread.id) ?? (thread.source === 'vscode' && current?.roots.includes(thread.cwd) ? current : undefined);
}

export function fileUri(uri?: Uri): uri is Uri {
  return uri?.scheme === 'file' || uri?.scheme === 'vscode-remote';
}

export function windowProject(folders: readonly WorkspaceFolder[] | undefined, workspaceFile: Uri | undefined,
  name: string | undefined, file: Uri | undefined): { folder: string; workspace?: WorkspaceScope } | undefined {
  const roots = (folders ?? []).filter(folder => fileUri(folder.uri)).map(folder => folder.uri.fsPath);
  if (workspaceFile) {
    if (!roots.length || roots.length !== folders?.length) return;
    const path = fileUri(workspaceFile) ? workspaceFile.fsPath : undefined;
    const label = name || (path ? basename(path, '.code-workspace') : '未命名工作区');
    return { folder: roots[0], workspace: { id: workspaceId(path ?? workspaceFile.toString()), name: label, roots, file: path } };
  }
  if (roots.length) return { folder: roots[0] };
  if (folders?.length || !fileUri(file)) return;
  return { folder: dirname(file.fsPath) };
}

/** 目录会话通过 cwd 发现。工作区会话在同一 Codex 存储下用独立索引记录归属。 */
export function workspaceOwners(indexes: string | undefined) {
  const owners = new Map<string, WorkspaceScope>();
  if (!indexes) return owners;
  let files: Dirent[];
  try { files = readdirSync(indexes, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return owners;
    throw error;
  }
  for (const file of files) {
    if (!file.isFile() || !/^[a-f0-9]{24}\.json$/.test(file.name)) continue;
    try {
      const { workspace, history } = JSON.parse(readFileSync(join(indexes, file.name), 'utf8'));
      if (workspace?.id !== 'workspace:' + file.name.slice(0, -5) || !Array.isArray(workspace.roots) ||
        !Array.isArray(history)) continue;
      for (const entry of history) if (typeof entry?.id === 'string') owners.set(entry.id, workspace);
    } catch { /* 单个损坏的索引不影响其他工程的历史列表。 */ }
  }
  return owners;
}
