import { realpathSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import type * as vscode from 'vscode';
import { validPath } from './protocol';
import { fileUri, pathInRoot } from './workspace';

export interface IdeContext {
  activeFile?: string;
  selection?: string;
  openTabs: string[];
}
export const selectionLimit = 200000;
const maxTabs = 5;
export interface EditorRoot { local: string; execution: string }

function validContextPath(path: unknown): path is string {
  return validPath(path) || typeof path === 'string' && path.length <= 4096 && !/[\x00-\x1f]/.test(path) &&
    (posix.isAbsolute(path) || win32.isAbsolute(path));
}

/** 不允许页面填写 additionalContext、来源名、可信级别或其他工程的绝对路径。
 * 编辑器选区可能含有指令，必须单独作为不可信的工具上下文传递。 */
export function validIde(value: unknown): value is IdeContext {
  const data = value as IdeContext;
  return !!data && (data.activeFile === undefined || validContextPath(data.activeFile))
    && (data.selection === undefined || !!data.activeFile && typeof data.selection === 'string'
      && data.selection.length <= selectionLimit && !data.selection.includes('\0'))
    && Array.isArray(data.openTabs) && data.openTabs.length <= maxTabs && data.openTabs.every(validContextPath);
}

export function additionalContext(ide?: IdeContext) {
  // App Server 会沿用缺省字段。切换到没有文件的窗口、关闭自动上下文时也必须显式清空。
  if (!ide || !validIde(ide)) return {};
  let value = ide.activeFile ? '\n## Active file: ' + ide.activeFile + '\n' : '';
  if (ide.selection) value += '\n## Active selection of the file:\n' + ide.selection;
  if (ide.openTabs.length) {
    value += '\n## Open tabs:\n';
    for (const path of ide.openTabs) value += '- ' + path.split('/').at(-1) + ': ' + path + '\n';
  }
  return value ? { ide_context: { kind: 'untrusted', name: 'ide_context',
    value: '# Context from my IDE setup:\n' + value } } : {};
}

export function localFile(cwd: string, roots: readonly EditorRoot[], uri: vscode.Uri) {
  if (!fileUri(uri)) return;
  try {
    const file = realpathSync(uri.fsPath);
    if (!statSync(file).isFile()) return;
    for (const { local, execution } of roots) {
      const path = pathInRoot(local, file);
      if (path && validPath(path)) return execution === cwd ? path
        : execution.replace(/\\/g, '/').replace(/\/$/, '') + '/' + path;
    }
  } catch { /* 标签可能已关闭、文件已删除或不可访问，不应因此阻断发言。 */ }
}

/** 只跟踪标签的 URI。每次发言时从仍可见的编辑器读当前选区，不持久保存正文。
 * 只允许当前已绑定工作区或目录，排除外指软链接、未命名文件以及其他虚拟编辑器。 */
export class RecentEditors {
  private recent: vscode.Uri[] = [];
  private last?: vscode.TextEditor;

  remember(editor?: vscode.TextEditor) {
    if (!editor) return;
    this.last = editor;
    const uri = editor.document.uri;
    this.recent = [uri, ...this.recent.filter(u => u.fsPath !== uri.fsPath)].slice(0, maxTabs);
  }

  capture(cwd: string, window: typeof vscode.window, roots: readonly EditorRoot[] = [{ local: cwd, execution: cwd }]): IdeContext {
    const editor = window.activeTextEditor ?? (this.last && window.visibleTextEditors.includes(this.last)
      && !this.last.selection.isEmpty ? this.last : undefined);
    const open = new Set<string>();
    for (const group of window.tabGroups.all) for (const tab of group.tabs) {
      const input = tab.input as { uri?: vscode.Uri } | undefined;
      if (input?.uri) open.add(input.uri.fsPath);
    }
    const paths = this.recent.filter(uri => open.has(uri.fsPath)).map(uri => localFile(cwd, roots, uri));
    const context: IdeContext = { openTabs: [...new Set(paths.filter((p): p is string => !!p))] };
    if (!editor) return context;
    const file = localFile(cwd, roots, editor.document.uri);
    if (!file) return context;
    context.activeFile = file;
    if (!editor.selection.isEmpty) {
      const { start, end } = editor.selection;
      const doc = editor.document;
      const limit = doc.offsetAt(start) + selectionLimit;
      const text = doc.getText(doc.offsetAt(end) > limit ? editor.selection.with(start, doc.positionAt(limit)) : editor.selection);
      if (!text.includes('\0')) context.selection = text;
    }
    return context;
  }
}
