import { execFile, spawn } from 'node:child_process';
import { homedir, hostname } from 'node:os';
import { isAbsolute, join, posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import { name, publisher } from '../package.json';
import { Client } from './client';
import { findCodex, selectCodex } from './executable';
import { inlineImage, type ImageReply } from './images';
import { readLegacyItem, type ImageQuery } from './itemImages';
import { projectPaths } from './paths';
import type { State } from './protocol';
import { directory, workspaceId, type WorkspaceScope } from './workspace';

export interface Mapping {
  localFolder: string;
  remoteFolder: string;
  sshHost?: string;
  distribution?: string;
  relayPath?: string;
}
export interface Preferences {
  backend?: 'auto' | 'native' | 'wsl';
  distribution?: string;
  mappings?: Mapping[];
  executable?: string;
  bundled?: string; // 当前 VS Code 宿主的安装位置，不传给其他执行主机。
  sshConfig?: string;
  analytics?: boolean;
}

export interface Target {
  kind: 'native' | 'wsl' | 'ssh';
  local: string;
  folder: string;
  convert?: boolean;
  host?: string;
  distribution?: string;
  relayPath?: string;
  settings: Preferences;
  workspace?: WorkspaceScope;
  localRoots?: string[];
  mappedWorkspace?: boolean;
}

const execute = promisify(execFile);
function wslProgram() {
  return process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe') : 'wsl.exe';
}

/** 本地盘符和 WSL UNC 地址都要交给指定发行版的 wslpath 解析，不能假定挂载点一定在 /mnt。 */
export function selectTarget(local: string, settings: Preferences, windows: boolean, hasWSL: boolean): Target {
  const normalize = (path: string) => windows ? win32.normalize(path).replace(/\\$/, '').toLowerCase() : posix.resolve(path);
  const mapping = settings.mappings?.find(m => typeof m?.localFolder === 'string' && normalize(m.localFolder) === normalize(local));
  const base = { local, settings };
  if (mapping) {
    if (!mapping.remoteFolder || !posix.isAbsolute(mapping.remoteFolder))
      throw new Error('请将 remoteCodex.projectMappings 中的 remoteFolder 设置为 Linux 绝对路径。');
    if (mapping.sshHost) {
      if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(mapping.sshHost))
        throw new Error('sshHost 必须是 SSH 配置中的主机名或别名。');
      if (mapping.relayPath && !posix.isAbsolute(mapping.relayPath)) throw new Error('relayPath 必须是 Linux 绝对路径。');
      return { ...base, kind: 'ssh', host: mapping.sshHost, folder: mapping.remoteFolder, relayPath: mapping.relayPath };
    }
    if (!windows) throw new Error('非 Windows 本地窗口的工程映射需要指定 sshHost。');
    return { ...base, kind: 'wsl', folder: mapping.remoteFolder, distribution: mapping.distribution || settings.distribution };
  }
  if (windows) {
    const unc = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(?:\\|$)/i.exec(local);
    const nativePath = settings.executable && /^[a-z]:[\\/]/i.test(settings.executable);
    if (unc || settings.backend === 'wsl' || (settings.backend !== 'native' && hasWSL && !nativePath))
      return { ...base, kind: 'wsl', folder: local, convert: true, distribution: unc?.[1] || settings.distribution };
  }
  return { ...base, kind: 'native', folder: local };
}

async function wslInstalled(settings: Preferences) {
  if (process.platform === 'win32' && (!settings.backend || settings.backend === 'auto')) {
    try {
      const result = await execute(wslProgram(), ['--list', '--quiet'],
        { encoding: 'buffer', windowsHide: true, timeout: 6000, cwd: homedir() });
      return !!result.stdout.toString('utf16le').trim();
    } catch { /* 没有安装发行版时仍可使用 Windows 原生 CLI。 */ }
  }
  return false;
}

function diskTarget(folder: string, settings: Preferences, hasWSL: boolean) {
  const target = selectTarget(directory(folder), settings, process.platform === 'win32', hasWSL);
  if (target.kind === 'native' && !['darwin', 'linux', 'win32'].includes(process.platform))
    throw new Error(`Remote Codex 暂不支持在 ${process.platform} 本机运行。可通过 SSH 连接 Linux 工程。`);
  return target;
}

export async function resolveTarget(folder: string, settings: Preferences): Promise<Target> {
  return diskTarget(folder, settings, await wslInstalled(settings));
}

export async function resolveWorkspaceTarget(workspace: WorkspaceScope, settings: Preferences): Promise<Target> {
  const available = await wslInstalled(settings);
  const targets = workspace.roots.flatMap(root => {
    try { return [diskTarget(root, settings, available)]; }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code!)) throw error;
      return [];
    }
  });
  const primary = targets[0];
  if (!primary) throw new Error('当前工作区没有可用的工程目录。');
  let distribution = primary.distribution?.trim();
  const sameHost = targets.every(root => root.kind === primary.kind && root.host === primary.host);
  const distributions = new Set(targets.map(root => root.distribution?.trim().toLowerCase() || ''));
  if (sameHost && primary.kind === 'wsl' && distributions.size === 2 && distributions.delete('')) {
    const { stdout } = await execute(wslProgram(), ['--exec', '/usr/bin/printenv', 'WSL_DISTRO_NAME'],
      { cwd: homedir(), timeout: 6000, windowsHide: true });
    distributions.add(stdout.trim().toLowerCase());
    distribution ||= stdout.trim();
  }
  if (!sameHost || distributions.size > 1)
    throw new Error('请将工作区的所有文件夹配置到同一执行主机或 WSL 发行版。');
  const mapped = targets.some(root => root.kind !== 'native' && !root.convert);
  const toLinux = async (file: string) => {
    const { stdout } = await execute(wslProgram(), [
      ...(distribution ? ['--distribution', distribution] : []),
      '--exec', '/usr/bin/wslpath', '-u', file,
    ], { cwd: homedir(), timeout: 6000, windowsHide: true });
    return stdout.trimEnd();
  };
  const roots = await Promise.all(targets.map(root => root.convert ? toLinux(root.folder) : root.folder));
  const converted = workspace.file && primary.convert && !mapped ? await toLinux(workspace.file).catch(() => undefined) : undefined;
  const file = converted || workspace.file;
  const windowHost = mapped || primary.convert && workspace.file && !converted ? hostname() : workspace.windowHost;
  const path = file && !converted && process.platform === 'win32' ? file.toLowerCase() : file;
  const id = path ? workspaceId((windowHost ? windowHost + '\0' : '') + path) : workspace.id;
  return { ...primary, distribution, workspace: { ...workspace, id, roots, file, windowHost },
    localRoots: targets.map(root => root.local), mappedWorkspace: mapped };
}

// 非交互式 WSL 和 SSH 往往不加载用户的 nvm 配置。先尝试 VS Code Server 自带的 Node，
// 再查系统 Node 和 nvm。以下脚本为固定内容，变量仅以位置参数传递，工程名不参与拼接。
const nodeBootstrap = `set -eu
unset NODE_OPTIONS NODE_CHANNEL_FD
node_bin=""
for bin in "$HOME"/.vscode-server/bin/*/node "$HOME"/.vscode-server/cli/servers/*/server/node "$HOME"/.nvm/versions/node/*/bin/node /usr/local/bin/node /usr/bin/node; do
  if [ -x "$bin" ] && "$bin" -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)' >/dev/null 2>&1; then node_bin="$bin"; break; fi
done
if [ -z "$node_bin" ]; then echo '请在目标 Linux 安装 Node.js 20+ 或先用远程 VS Code 打开一次工程。' >&2; exit 11; fi`;
const bootstrap = `${nodeBootstrap}
relay=""
if [ "$2" = wsl ]; then
  relay=$(wslpath -u "$(printf %s "$3" | base64 -d)")
elif [ -n "$3" ]; then
  relay=$(printf %s "$3" | base64 -d)
else
  relay=$(ls -1v "$HOME"/.vscode-server/extensions/${publisher}.${name}-*/dist/relay.cjs 2>/dev/null | tail -n 1)
fi
if [ ! -f "$relay" ]; then echo '目标缺少 relay.cjs，请在执行主机安装新版 Remote Codex，或配置 relayPath。' >&2; exit 12; fi
if [ "$2" = ssh ] && [ -z "$3" ] && [ ! -f "$(dirname "$relay")/terminalStart.cjs" ]; then
  echo '执行端版本过旧，请将该主机的 Remote Codex 更新到 0.1.26 或以上版本。' >&2; exit 13
fi
exec "$node_bin" "$relay" "$1"`;
const encode = (text: string) => Buffer.from(text).toString('base64');

export function relayCommand(target: Target, stop: boolean, bundle: string, upgradePid?: number, picture?: ImageQuery) {
  const { kind, folder, settings } = target;
  // 新旧中转不能互用。不给旧中转传入它识别的目录字段，避免它启动或连接旧版后台。
  const payload = encode(JSON.stringify({ remoteCodexFolder: folder, picture,
    convert: target.convert, stop, upgradePid, analytics: settings.analytics,
    terminalStart: !stop && !picture && process.env.REMOTE_CODEX_TERMINAL_START === '1' || undefined,
    workspace: target.workspace,
    executable: settings.executable?.startsWith('/') ? settings.executable : undefined }));
  if (kind === 'wsl') return wslCommand(target, bootstrap, payload, 'wsl', encode(bundle));
  // SSH 远端命令会经过登录 shell。脚本固定并转义，仅附加 base64 数据，禁止把路径解释为命令。
  const command = "/bin/sh -c '" + bootstrap.replaceAll("'", "'\\''") + "' remote-codex " + payload
    + " ssh '" + encode(target.relayPath || '') + "'";
  const ssh = sshCommand(target);
  return { file: ssh.file, args: [...ssh.args, ssh.host, command] };
}

/** 0.1.19–0.1.22 的常驻服务把查看图片也限制在工程内。任务运行中不能替换它，
 * 仅在原条目被旧服务拒绝时由执行主机重新核对。映射窗口绝不访问本地同名文件。 */
export async function loadItemPicture(target: Target, client: Client, state: State, query: ImageQuery, bundle = __dirname) {
  try { return await client.send(query); }
  catch (error) {
    if (state.supportsRecordedImages || query.markdown || !(error instanceof Error) ||
        !/^(只显示当前工程内的图片$|ENOENT:|ENOTDIR:)/.test(error.message)) throw error;
  }
  if (target.kind === 'native') {
    const cli = findCodex({ setting: target.settings.executable, bundled: target.settings.bundled, bundleDir: bundle });
    return readLegacyItem(cli, state.cwd, query, state.workspace?.roots ?? [state.cwd]);
  }
  const command = relayCommand(target, false, join(bundle, 'relay.cjs'), undefined, query);
  const { stdout } = await execute(command.file, command.args, {
    cwd: homedir(), windowsHide: true, timeout: 25000, maxBuffer: 12 * 1024 * 1024,
  });
  const reply: ImageReply = JSON.parse(stdout);
  if (reply.type !== 'image') throw new Error('请更新执行端的 Remote Codex 后重试');
  return inlineImage(reply.base64, reply.mime);
}

function wslCommand(target: Target, script: string, ...args: string[]) {
  const distribution = target.distribution?.trim();
  if (distribution && !/^[\w. -]+$/.test(distribution)) throw new Error('WSL 发行版名称无效');
  return { file: wslProgram(), args: [...(distribution ? ['--distribution', distribution] : []),
    '--exec', '/bin/sh', '-c', script, 'remote-codex', ...args] };
}

function sshCommand(target: Target) {
  if (target.kind !== 'ssh' || !target.host || !/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(target.host))
    throw new Error('未指定有效的 SSH 主机');
  const file = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe') : '/usr/bin/ssh';
  const config = target.settings.sshConfig?.trim();
  if (config && !isAbsolute(config)) throw new Error('SSH 配置文件需要绝对路径');
  return { file, host: target.host, args: ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    ...(config ? ['-F', config] : [])] };
}

// 本地映射窗口需要从原执行主机连接内网地址。SSH 使用标准直连通道，WSL 使用同一发行版的 Node。
export function portCommand(target: Target, host: string, port: number) {
  if (target.kind === 'wsl') {
    const pipe = 'const socket=require("node:net").connect(+process.argv[2], process.argv[1]);'
      + 'socket.on("error",()=>process.exit(1)); process.stdin.pipe(socket).pipe(process.stdout);';
    return wslCommand(target, nodeBootstrap + '\nexec "$node_bin" -e "$1" "$2" "$3"', pipe, host, String(port));
  }
  const ssh = sshCommand(target);
  return { file: ssh.file, args: [...ssh.args, '-o', 'ConnectTimeout=12', '-W', '[' + host + ']:' + port, ssh.host] };
}

/** 中转仅在首份真实快照抵达时算连接成功。失败不会自动改投另一台主机或重发操作。 */
export async function connectTarget(target: Target, onState: (state: State) => void, onClose: () => void,
  stop = false, bundleDir = __dirname, upgradePid?: number): Promise<Client> {
  let latest: State | undefined;
  let accepted = false;
  const connection = await openTarget(target, state => {
    if (accepted) onState(state);
    else latest = state;
  }, () => { if (accepted) onClose(); }, stop, bundleDir, upgradePid);
  try {
    if (!latest?.isolated)
      throw new Error('执行端尚未隔离会话，请先更新执行端的 Remote Codex 后重连。');
    if (target.workspace && latest.workspace?.id !== target.workspace.id)
      throw new Error('执行端尚未支持 VS Code 工作区，请更新该主机上的 Remote Codex。');
    if (!stop && target.workspace) await connection.send({ type: 'workspace', workspace: target.workspace });
    accepted = true;
    onState(latest);
    return connection;
  } catch (error) {
    connection.dispose();
    throw error;
  }
}

async function openTarget(target: Target, onState: (state: State) => void, onClose: () => void,
  stop: boolean, bundleDir: string, upgradePid?: number): Promise<Client> {
  const { settings, local } = target;
  if (target.kind === 'native') {
    const paths = projectPaths(local, undefined, true, target.workspace);
    return Client.connect(paths, onState, onClose, stop ? undefined : () => ({
      ...selectCodex({ setting: settings.executable, bundled: settings.bundled, bundleDir }),
      analytics: settings.analytics,
      agentFile: join(bundleDir, 'agent.cjs'),
    }), upgradePid);
  }
  const command = relayCommand(target, stop, join(bundleDir, 'relay.cjs'), upgradePid);
  return new Promise<Client>((resolve, reject) => {
    const child = spawn(command.file, command.args, { cwd: homedir(), stdio: 'pipe', shell: false, windowsHide: true });
    let diagnostic = '';
    let connected = false;
    const close = () => {
      child.stdin.end();
      if (child.exitCode === null && !child.killed) child.kill();
    };
    const timeout = setTimeout(() => { reject(new Error('连接目标超时，请检查 WSL 或 SSH 配置。')); close(); }, 25000);
    child.on('error', e => { clearTimeout(timeout); reject(e); });
    child.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-1200); });
    const client = new Client(child.stdout, child.stdin, close, state => {
      if (!connected) { connected = true; clearTimeout(timeout); resolve(client); }
      onState(state);
    }, () => {
      clearTimeout(timeout);
      if (connected) onClose();
      else reject(new Error(diagnostic.trim() || '未能连接目标常驻服务。请检查目标路径和 CLI 安装。'));
    });
  });
}

/** 只把后端已验证的工程路径映射为本地窗口可以打开的地址。 */
export async function localWSLPath(distribution: string | undefined, folder: string) {
  if (!posix.isAbsolute(folder)) throw new Error('WSL 工程需要绝对路径');
  const { stdout } = await execute(wslProgram(), [...(distribution ? ['--distribution', distribution] : []),
    '--exec', '/usr/bin/wslpath', '-w', folder], { cwd: homedir(), timeout: 6000, windowsHide: true });
  return stdout.trimEnd();
}
