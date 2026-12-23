import { existsSync, lstatSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

function samePath(a: string, b: string) {
  if (!relative(a, b)) return true;
  try { return !relative(realpathSync.native(a), realpathSync.native(b)); }
  catch { return false; } // 首次启动或尚未登录时路径可能还不存在。
}

/** 会话、服务锁和工作区索引保持独立。执行端的 CODEX_HOME 只用于定位登录。 */
export function codexHome(home = homedir()) {
  const custom = process.env.REMOTE_CODEX_HOME;
  if (custom && !isAbsolute(custom)) throw new Error('REMOTE_CODEX_HOME 需要独立的绝对路径。');
  const dir = custom ? resolve(custom) : join(home, '.remote-codex', 'codex-home');
  if (samePath(dir, join(home, '.codex')) || process.env.CODEX_HOME && samePath(dir, process.env.CODEX_HOME))
    throw new Error('请为 Remote Codex 使用独立的存储目录。');
  return dir;
}

/** 仅在已核验的私有目录中链接登录文件。由 CLI 读写和刷新，扩展不读取凭据。
 * 链接可先于登录文件存在，Codex 重新登录或原子替换文件后仍指向原路径。 */
export function linkCodexLogin(dir: string) {
  if (process.env.REMOTE_CODEX_HOME) return; // 显式配置的独立环境保留自己的账号和提供商。
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  if (!isAbsolute(home)) throw new Error('请将执行端的 CODEX_HOME 设为绝对路径。');
  const source = join(home, 'auth.json');
  const login = join(dir, 'auth.json');
  try {
    symlinkSync(source, login, 'file');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      // 不覆盖旧版已有的独立登录。不同工程并发冷启动也只会创建一次链接。
      const entry = lstatSync(login);
      if (entry.isFile()) return;
      if (entry.isSymbolicLink() && samePath(resolve(dir, readlinkSync(login)), source)) return login;
      throw new Error('Remote Codex 的登录链接与执行端 CODEX_HOME 不一致，请检查各入口的登录路径。');
    }
    if (process.platform === 'win32' && code === 'EPERM') {
      if (!existsSync(source)) return;
      throw new Error('无法链接 Codex 登录文件。请在 Windows 中允许创建符号链接，或使用 WSL。');
    }
    throw error;
  }
  return login;
}

export function codexEnvironment(dir: string) {
  const env = { ...process.env };
  for (const key of ['CODEX_SQLITE_HOME', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_TOOL_CALL_ID', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
    'REMOTE_CODEX_TERMINAL_START']) delete env[key];
  env.CODEX_HOME = dir;
  return env;
}

/** 用户指定的包装脚本也可能另设 CODEX_HOME。初始化时核验，发现不匹配就停止读取历史。 */
export function checkCodexHome(dir: string, reported?: string) {
  if (reported && (!isAbsolute(reported) || relative(realpathSync.native(dir), realpathSync.native(reported))))
    throw new Error('CLI 使用了不同的存储目录，请检查 remoteCodex.executable 是否覆盖了 CODEX_HOME。');
}
