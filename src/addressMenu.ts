import * as vscode from 'vscode';
import { type EditorPorts, PortForwards } from './portForward';
import type { Target } from './target';

const editorPorts: EditorPorts = {
  async resolve(port) {
    const uri = vscode.Uri.parse('http://127.0.0.1:' + port + '/');
    const local = await vscode.env.asExternalUri(uri);
    if (!/^https?$/.test(local.scheme) || !/^(?:localhost|127\.0\.0\.1|\[::1\]):\d+$/i.test(local.authority))
      throw new Error('VS Code 未返回本机回环地址，已取消打开。');
    return local.authority;
  },
  async close(port) {
    // closeInline 会优先操作「端口」面板的多选项，先清掉批量操作上下文，只传入本窗口创建的转接端口。
    try {
      await vscode.commands.executeCommand('setContext', 'tunnelViewMultiSelection', undefined);
      await vscode.commands.executeCommand('remote.tunnel.closeInline', {
        tunnelType: 'Forwarded', remoteHost: '127.0.0.1', remotePort: port, source: { description: 'Remote Codex' },
      });
    } catch {
      throw new Error('已停止转发。若 VS Code 的「端口」面板仍列出 127.0.0.1:' + port + '，请在该行停止转发。');
    }
  },
};

export class AddressMenu {
  private readonly ports = new PortForwards(vscode.env.remoteName ? editorPorts : undefined,
    message => void vscode.window.showWarningMessage(message));

  async open(target: Target, address: URL, current: () => boolean, forward: boolean) {
    const existing = this.ports.local(target, address);
    const choices = [
      { label: '直接打开', description: address.host, action: 'direct' },
      { label: '通过端口转发打开', description: existing ? '复用 ' + existing : '新建转发', action: 'forward' },
    ];
    if (existing) choices.push({ label: '删除转发端口', description: existing, action: 'remove' });
    const choice = forward ? { action: 'forward' } :
      await vscode.window.showQuickPick(choices, { title: '选择打开方式', placeHolder: address.href });
    if (!choice || !current()) return;
    if (choice.action === 'remove') {
      if (this.ports.local(target, address) !== existing) return;
      await this.ports.remove(target, address);
      vscode.window.setStatusBarMessage('已删除转发端口 ' + existing, 3000);
      return;
    }
    const href = choice.action === 'forward' ? await this.ports.forward(target, address) : address.href;
    // 这里拿到的已经是浏览器要访问的地址。用 vscode.open 保留原始转义，避免再次自动转发 localhost。
    if (current()) await vscode.commands.executeCommand('vscode.open', href);
  }

  dispose() { this.ports.dispose(); }
}
