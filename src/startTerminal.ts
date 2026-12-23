import * as vscode from 'vscode';
import { homedir } from 'node:os';
import { stageStart } from './recovery';
import type { Target } from './target';

/** 工作区扩展和集成终端位于同一宿主。远程窗口直接在该主机启动，
 * 本地映射则由 helper 按原配置连接 WSL / SSH。始终使用自己新建的终端。 */
export async function startTerminal(target: Target, signal: AbortSignal, automatic: boolean) {
  signal.throwIfAborted();
  const start = stageStart(target, __dirname);
  let terminal: vscode.Terminal | undefined;
  let closed: vscode.Disposable | undefined;
  try {
    terminal = vscode.window.createTerminal({
      name: 'Remote Codex · 启动常驻服务', isTransient: true, hideFromUser: automatic, cwd: homedir(),
      shellPath: process.execPath, shellArgs: [start.helper, start.id],
      env: { ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: null, NODE_CHANNEL_FD: null },
    });
    let didClose = false;
    closed = vscode.window.onDidCloseTerminal(t => { if (t === terminal) didClose = true; });
    if (!automatic) terminal.show(true);
    await start.wait(signal, () => didClose);
  } finally {
    closed?.dispose();
    if (automatic || signal.aborted) terminal?.dispose();
    start.dispose();
  }
}
