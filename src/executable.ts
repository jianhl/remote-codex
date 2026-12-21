import { accessSync, constants, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { launcher } from './runtime';

export function runnable(file: string) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile() && realpathSync(file) !== launcher;
  } catch { return false; }
}

interface Options {
  setting?: string;
  bundled?: string;
  preferBundled?: boolean;
  home?: string;
  path?: string;
  extensionRoots?: string[];
}

/** 有的 VS Code 进程没有加载 nvm，而且 getExtension 只能看到当前宿主启用的扩展。
 * 先查 VS Code 登记的实际安装目录，缺少清单时再查版本目录。只认官方扩展 ID。
 */
function officialLocations(root: string): string[] {
  const valid = (name: unknown): name is string =>
    typeof name === 'string' && /^openai\.chatgpt-[0-9][\w.-]*$/.test(name);
  const folders: string[] = [];
  try {
    const list = JSON.parse(readFileSync(join(root, 'extensions.json'), 'utf8'));
    for (const ext of list)
      if (ext?.identifier?.id === 'openai.chatgpt' && valid(ext.relativeLocation))
        folders.push(join(root, ext.relativeLocation));
  } catch { /* 旧版和独立安装可能没有清单。 */ }
  try {
    folders.push(...readdirSync(root).filter(valid).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map(name => join(root, name)));
  } catch { /* 本机不一定有远程扩展目录。 */ }
  return folders;
}

export function findCodex(options: Options = {}) {
  const setting = options.setting?.trim();
  const win = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  if (setting) {
    if (!isAbsolute(setting) || !runnable(setting))
      throw new Error('remoteCodex.executable 需要执行端可运行的绝对路径，请检查 ' + setting);
    return setting;
  }
  const home = options.home ?? homedir();
  const name = win ? 'codex.exe' : 'codex';
  const roots = options.extensionRoots ?? [
    ...(process.env.VSCODE_AGENT_FOLDER ? [join(process.env.VSCODE_AGENT_FOLDER, 'extensions')] : []),
    ...(win || mac ? ['.vscode', '.vscode-insiders', '.vscode-server', '.vscode-server-insiders']
      : ['.vscode-server', '.vscode-server-insiders', '.vscode', '.vscode-insiders']).map(dir => join(home, dir, 'extensions')),
  ];
  const bin = (win ? 'windows' : mac ? 'macos' : 'linux')
    + '-' + (process.arch === 'arm64' ? 'aarch64' : 'x86_64');
  const path = (options.path ?? process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  // 不通过 shell 解析 npm 的 .cmd 包装，优先使用真实的编译版程序。
  const candidates = [...path, join(home, '.local', 'bin'), join(home, '.codex', 'bin')].map(p => join(p, name));
  const fromPath = candidates.find(runnable);
  if (fromPath && !options.preferBundled) return fromPath;
  const locations = [options.bundled, ...roots.filter(isAbsolute).flatMap(officialLocations)];
  for (const location of new Set(locations)) {
    if (!location || !isAbsolute(location)) continue;
    const file = resolve(location, 'bin', bin, name);
    if (runnable(file)) return file;
  }
  if (fromPath) return fromPath;
  if (!win) {
    // Remote - SSH 的非登录环境通常看不到 nvm 加入的 PATH，按版本从新到旧查找。
    const nvm = join(home, '.nvm', 'versions', 'node');
    try {
      const versions = readdirSync(nvm).filter(v => /^v[0-9.]+$/.test(v))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      const file = versions.map(v => join(nvm, v, 'bin', name)).find(runnable);
      if (file) return file;
    } catch { /* 未安装 nvm */ }
    if (mac) {
      // 从访达或 Dock 启动的 VS Code 可能没有加载 Homebrew 的 PATH。
      const app = 'Codex.app/Contents/Resources/codex';
      const file = ['/opt/homebrew/bin/codex', '/usr/local/bin/codex',
        join(home, 'Applications', app), join('/Applications', app)].find(runnable);
      if (file) return file;
      throw new Error('macOS 本机未找到 Codex。请安装官方 Codex 扩展或 CLI，或将 remoteCodex.executable 设为本机 codex 的绝对路径。');
    }
  } else {
    // Windows 全局 npm 安装通常只有 codex.cmd，直接查找包中的原生可执行文件。
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    for (const dir of [...path, join(home, 'AppData', 'Roaming', 'npm')]) {
      const pkg = join(dir, 'node_modules', '@openai', 'codex');
      const vendor = join('vendor', arch + '-pc-windows-msvc', 'codex', name);
      for (const file of [join(pkg, vendor), join(pkg, 'node_modules', '@openai', 'codex-win32-' + process.arch, vendor)])
        if (runnable(file)) return file;
    }
  }
  if (win) throw new Error('Windows 本机未找到 codex.exe。请安装官方 Codex 扩展，或在本机设置 remoteCodex.executable。');
  throw new Error('当前 Linux 执行端未找到 codex。请安装官方 Codex 扩展或 CLI，或配置 remoteCodex.executable 的 Linux 绝对路径。');
}
