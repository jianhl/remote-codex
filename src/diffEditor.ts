import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { basename, relative, resolve } from 'node:path';
import { destination, editsIn } from './changes';
import { registerDiffSyntax } from './diffSyntax';
import type { Client } from './client';
import type { Target } from './target';
import { comparison, currentFile, workspaceFile, workspaceText } from './comparison';
import { validPath, type Answer, type State } from './protocol';
import { pathInRoot, sameProject } from './workspace';

type Preview = Extract<Answer, { type: 'preview' }>;
const scheme = 'remote-codex-diff';
const options = { preview: false, viewColumn: vscode.ViewColumn.Active };

// vscode.diff 的布局由右侧文档的语言设置决定。仅切换这份只读快照的语言，
// 即使拖窄编辑器也保留左右两栏，不写用户配置，不影响 Git 对比或工作区原文件。
async function prepareLayout(right: vscode.Uri) {
  const document = await vscode.workspace.openTextDocument(right);
  const config = vscode.workspace.getConfiguration('diffEditor', document);
  if (!config.get('renderSideBySide', true) || config.get('useInlineViewWhenSpaceIsLimited', true))
    await vscode.languages.setTextDocumentLanguage(document, scheme);
}

/** 对比使用一对独立的只读快照。文件按钮单独打开当前工程文件，不把旧补丁写回磁盘。 */
export class DiffEditor implements vscode.TextDocumentContentProvider {
  private readonly documents = new Map<string, string>();

  constructor(context: vscode.ExtensionContext) {
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(scheme, this),
      registerDiffSyntax(scheme),
      vscode.workspace.onDidCloseTextDocument(doc => {
        if (doc.uri.scheme === scheme) this.documents.delete(doc.uri.path);
      }),
    );
  }

  provideTextDocumentContent(uri: vscode.Uri) {
    const text = this.documents.get(uri.path);
    if (text === undefined) throw new Error('该快照已过期，请回到会话重新打开。');
    return text;
  }

  private snapshot(key: string, side: string, file: string, text: string) {
    const uri = vscode.Uri.from({ scheme, path: '/' + key + '/' + side + '/' + basename(file) });
    this.documents.set(uri.path, text);
    return uri;
  }

  async open(preview: Preview | undefined, state: State, data: object, target: Target, client: Client) {
    const request = data as Record<string, unknown>;
    const source = request.preview === true ? preview : state;
    if (!source?.threadId || source.threadId !== request.threadId || typeof request.turnId !== 'string')
      throw new Error('会话已切换，请重新选择文件变更。');
    const edits = source.tasks.flatMap(editsIn);
    let index: number;
    if (request.type === 'openDiff' && request.entryId === undefined) {
      // 整组摘要上的键盘快捷键没有指定文件，多条记录时先选出具体的修改。
      const items = edits.flatMap((edit, n) => edit.turnId === request.turnId ? [{
        label: basename(destination(edit.change)), description: relative(source.cwd, resolve(source.cwd, edit.change.path)),
        index: n,
      }] : []);
      if (items.length === 0) throw new Error('这轮任务还没有可用的文件变更。');
      const picked = items.length === 1 ? items[0] : await vscode.window.showQuickPick(
        items.map((item, i) => ({ ...item, label: (i + 1) + '. ' + item.label })),
        { placeHolder: '选择要对比的修改（按编辑顺序排列）', matchOnDescription: true });
      if (!picked) return;
      index = picked.index;
    } else {
      if (typeof request.entryId !== 'string' || !Number.isSafeInteger(request.index))
        throw new Error('文件变更引用无效，请重新选择。');
      index = edits.findIndex(e => e.turnId === request.turnId && e.entryId === request.entryId
        && e.index === request.index);
    }
    if (index < 0) throw new Error('未找到这次修改，请刷新会话。');
    // 只使用当前窗口已确认的记录，即使网页消息附带了文件名、目录或正文也不会采用。
    const own = sameProject(source, state) && vscode.workspace.isTrusted;
    const native = target.kind === 'native';
    const local = native || target.convert && !target.mappedWorkspace;
    const locate = (file: string) => {
      const roots = state.workspace?.roots ?? [state.cwd];
      for (const [i, root] of roots.entries()) {
        const path = pathInRoot(root, file, !native);
        if (validPath(path)) return { root, path, localRoot: native ? root : target.localRoots?.[i] ?? target.local };
      }
      throw new Error('只能打开当前工程内的文件。');
    };
    const readCurrent = async (file: string) => {
      const { root, localRoot, path } = locate(file);
      if (local) return workspaceText(localRoot, path);
      if (!state.supportsChangeText)
        throw new Error('请在所属远程工程打开文件，或在任务结束后更新并重启执行端的常驻服务。');
      const reply = await client.send({ type: 'changeText', path, ...(state.workspace && { root }) }).catch(error => {
        // 0.1.8 的常驻服务用一条固定错误返回路径解析失败，没有独立的缺失标记。
        if (state.agentVersion === '0.1.8' && error.message === '文件不存在或无法访问，可能已移动或删除。')
          return { type: 'changeText' as const, text: null };
        throw error;
      });
      if (reply?.type !== 'changeText') throw new Error('未能读取远程文件。');
      return reply.text;
    };

    const key = randomUUID();
    const change = edits[index].change;
    if (request.type === 'openFile') {
      if (!own) throw new Error('请在文件所属的受信任工程中打开文件。');
      const file = currentFile(source.cwd, edits, index, !native);
      let text: string | null | undefined = null;
      if (file && local) {
        const { localRoot, path } = locate(file);
        const actual = await workspaceFile(localRoot, path);
        if (actual !== null) {
          await vscode.window.showTextDocument(vscode.Uri.file(actual), options);
          return;
        }
      } else if (file) {
        // 显式 SSH / WSL 映射没有本机可编辑的同一份文件，按需取执行端当前正文。
        text = await readCurrent(file);
        if (text === undefined) throw new Error('无法读取远程文件。');
      }
      // 文件在记录生成后被移除时，只打开空白虚拟文档，避免创建同名文件。
      const label = !file ? '文件已删除' : text === null ? '文件不存在' : '远程只读';
      const name = basename(file ?? destination(change));
      const uri = this.snapshot(key, label, name, text ?? '');
      try {
        await vscode.commands.executeCommand('vscode.open', uri, options, name + ' · ' + label);
      } catch (error) {
        this.documents.delete(uri.path);
        throw error;
      }
      return;
    }

    const pair = await comparison(edits, index, own ? source.cwd : undefined, readCurrent, !native);
    const left = this.snapshot(key, '修改前', change.path, pair.before);
    const right = this.snapshot(key, '修改后', destination(change), pair.after);
    const name = change.path === destination(change) ? basename(change.path)
      : basename(change.path) + ' → ' + basename(destination(change));
    const title = [name, '修改前 ↔ 修改后', pair.note].filter(Boolean).join(' · ');
    try {
      await prepareLayout(right);
      // VS Code 切换虚拟文档语言时也会先发出一次关闭事件。
      this.documents.set(right.path, pair.after);
      await vscode.commands.executeCommand('vscode.diff', left, right, title, options);
    } catch (error) {
      this.documents.delete(left.path);
      this.documents.delete(right.path);
      throw error;
    }
  }
}
