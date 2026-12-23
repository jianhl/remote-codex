import { createHash } from 'node:crypto';
import { accessSync, constants, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative } from 'node:path';

const launcher = /[\\/]\.remote-codex[\\/]official[\\/]codex(?:\.exe)?$/i;
const extensionBin = /[\\/]openai\.chatgpt(?:-\d[^\\/]*)?[\\/]bin[\\/]/i;

export function runnable(file: string) {
  try {
    if (launcher.test(file)) return false;
    accessSync(file, constants.X_OK);
    const actual = realpathSync(file);
    return !launcher.test(actual) && statSync(actual).isFile();
  } catch { return false; }
}

// PATH 可能还保留着已卸载或回退的插件目录。内置程序只通过插件安装记录选择。
function standalone(file: string) {
  try { return !extensionBin.test(file) && runnable(file) && !extensionBin.test(realpathSync(file)); }
  catch { return false; }
}

interface Options {
  setting?: string;
  home?: string;
  path?: string;
  bundled?: string;
  bundleDir?: string;
}

export interface CodexSelection {
  executable: string;
  follow?: { roots: string[]; bundled: boolean };
}

function extensionRoots({ bundled, bundleDir, home = homedir() }: Options) {
  const roots: string[] = [];
  // 仅执行端提供安装位置。自定义扩展目录及远端 VS Code Server 也能在升级后重新定位。
  if (bundled && isAbsolute(bundled)) roots.push(dirname(bundled));
  if (bundleDir && isAbsolute(bundleDir) && /^remote-codex-lab\.remote-codex-\d/.test(basename(dirname(bundleDir))))
    roots.push(dirname(dirname(bundleDir)));
  const folder = process.env.VSCODE_AGENT_FOLDER;
  if (folder && isAbsolute(folder)) roots.push(join(folder, 'extensions'));
  const defaults = ['.vscode', '.vscode-insiders'];
  const server = ['.vscode-server', '.vscode-server-insiders'];
  for (const dir of process.platform === 'linux' ? [...server, ...defaults] : [...defaults, ...server])
    roots.push(join(home, dir, 'extensions'));
  return [...new Set(roots)];
}

function installed(root: string): string[] {
  const valid = (name: unknown): name is string =>
    typeof name === 'string' && /^openai\.chatgpt-\d[\w.-]*$/i.test(name);
  try {
    const list = JSON.parse(readFileSync(join(root, 'extensions.json'), 'utf8'));
    if (!Array.isArray(list)) return [];
    // 实际登记版本优先于版本号更大的残留目录，支持手动回退及卸载。
    return list.flatMap(entry => entry?.identifier?.id === 'openai.chatgpt' && valid(entry.relativeLocation)
      ? [entry.relativeLocation] : []);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return [];
  }
  // 没有清单的旧宿主才按版本目录查找。跳过 VS Code 已标记删除的版本。
  try {
    const names = readdirSync(root).filter(valid);
    let obsolete: Record<string, boolean> = {};
    try { obsolete = JSON.parse(readFileSync(join(root, '.obsolete'), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return []; }
    return names.filter(name => !obsolete[name]);
  } catch { return []; }
}

export function bundledCodex(roots: string[]) {
  if (process.arch !== 'x64' && process.arch !== 'arm64') return;
  const win = process.platform === 'win32';
  const os = win ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
  const bin = os + (process.arch === 'arm64' ? '-aarch64' : '-x86_64');
  for (const root of roots) {
    for (const name of installed(root).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
      const subpath = join(name, 'bin', bin, win ? 'codex.exe' : 'codex');
      const file = join(root, subpath);
      try {
        // 清单不能指定任意可执行文件，也不经由符号链接执行安装目录外的程序。
        if (runnable(file) && relative(realpathSync(root), realpathSync(file)) === subpath) return file;
      } catch { /* VS Code 正在替换此版本。 */ }
    }
  }
}

/** 版本目录变化和原地替换都可检测。快照不需要公开可执行文件的本机路径。 */
export function cliIdentity(file: string) {
  try {
    const stat = statSync(file);
    return createHash('sha256').update(JSON.stringify([realpathSync(file), stat.ino, stat.size, stat.mtimeMs]))
      .digest('hex').slice(0, 24);
  } catch { return undefined; }
}

export function selectCodex(options: Options = {}): CodexSelection {
  const setting = options.setting?.trim();
  if (setting) {
    if (!isAbsolute(setting) || !runnable(setting))
      throw new Error('remoteCodex.executable 需要执行端可运行的绝对路径，请检查 ' + setting);
    return { executable: setting };
  }
  const roots = extensionRoots(options);
  const file = bundledCodex(roots);
  return { executable: file ?? findStandalone(options), follow: { roots, bundled: !!file } };
}

export function findCodex(options: Options = {}) {
  return selectCodex(options).executable;
}

function findStandalone(options: Options) {
  const win = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  const home = options.home ?? homedir();
  const name = win ? 'codex.exe' : 'codex';
  const path = (options.path ?? process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  // 不通过 shell 解析 npm 的 .cmd 包装，优先使用真实的编译版程序。
  const candidates = [...path, join(home, '.local', 'bin'), join(home, '.codex', 'bin')].map(p => join(p, name));
  const fromPath = candidates.find(standalone);
  if (fromPath) return fromPath;
  if (!win) {
    // Remote - SSH 的非登录环境通常看不到 nvm 加入的 PATH，按版本从新到旧查找。
    const nvm = join(home, '.nvm', 'versions', 'node');
    try {
      const versions = readdirSync(nvm).filter(v => /^v[0-9.]+$/.test(v))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      const file = versions.map(v => join(nvm, v, 'bin', name)).find(standalone);
      if (file) return file;
    } catch { /* 未安装 nvm */ }
    if (mac) {
      // 从访达或 Dock 启动的 VS Code 可能没有加载 Homebrew 的 PATH。
      const app = 'Codex.app/Contents/Resources/codex';
      const file = ['/opt/homebrew/bin/codex', '/usr/local/bin/codex',
        join(home, 'Applications', app), join('/Applications', app)].find(standalone);
      if (file) return file;
    }
  } else {
    // Windows 全局 npm 安装通常只有 codex.cmd，直接查找包中的原生可执行文件。
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    for (const dir of [...path, join(home, 'AppData', 'Roaming', 'npm')]) {
      const modules = join(dir, 'node_modules', '@openai');
      const pkg = join(modules, 'codex');
      const native = 'codex-win32-' + process.arch;
      for (const root of [pkg, join(modules, native), join(pkg, 'node_modules', '@openai', native)]) {
        for (const bin of ['bin', 'codex']) {
          const file = join(root, 'vendor', arch + '-pc-windows-msvc', bin, name);
          if (standalone(file)) return file;
        }
      }
    }
  }
  const host = win ? 'Windows 本机' : mac ? 'macOS 本机' : 'Linux 执行端';
  throw new Error(host + '未找到 ' + name + '。请在该系统安装标准 Codex 插件或运行 npm install -g @openai/codex，'
    + '也可将 remoteCodex.executable 设为执行端 CLI 的绝对路径，然后重新连接。');
}
