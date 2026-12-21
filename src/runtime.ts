import { randomUUID, createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { ensurePrivate } from './paths';

/** 启动器独立于带版本号的扩展安装目录，确保插件更新或删除旧版本时已有连接不受影响。 */
export const officialDir = join(homedir(), '.remote-codex', 'official');
export const launcher = join(officialDir, 'codex');

export function endpoint(base: string, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const key = createHash('sha256').update(resolve(home)).digest('hex').slice(0, 16);
  const dir = join(base, key);
  const socket = join(dir, 'codex.sock');
  if (Buffer.byteLength(socket) > 107 || /[:?#%]/.test(socket))
    throw new Error('请使用较短且不含 : ? # % 的 Linux 用户目录。');
  return { dir, socket, log: join(dir, 'startup.log') };
}

function replace(path: string, data: Buffer | string, mode = 0o600) {
  // 多个 VS Code 窗口同时启动时不能让另一个进程读到写了一半的脚本或配置。
  try {
    const stat = lstatSync(path);
    if (stat.isFile() && (stat.mode & 0o777) === mode && readFileSync(path).equals(Buffer.from(data))) return;
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const tmp = path + '.' + randomUUID();
  try {
    writeFileSync(tmp, data, { mode, flag: 'wx' });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

export function installBridge(executable: string, version: string, bundle: string, base = officialDir) {
  const command = join(base, 'codex');
  if (!isAbsolute(executable) || resolve(executable) === command) throw new Error('请选择真实的 Codex CLI，不能递归调用启动器。');
  accessSync(executable, constants.X_OK);
  accessSync('/usr/bin/flock', constants.X_OK);
  ensurePrivate(join(base, '..'), base);
  const { dir } = endpoint(base);
  ensurePrivate(dir);
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const bridge = join(base, 'bridge.cjs');
  // 使用远端 VS Code Server 的 Node，路径有空格或引号时也不会被 shell 解释为其他命令。
  // 配置和控制套接字同属一个 CODEX_HOME。切换到另一账号安装启动器不能替换原账号的 CLI。
  replace(join(dir, 'cli.json'), JSON.stringify({ executable, version }));
  replace(bridge, readFileSync(bundle));
  // Linux 桌面版的 execPath 是 Electron，显式用 Node 入口，避免启动器拉起另一个编辑器窗口。
  replace(command, '#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec ' + quote(process.execPath) + ' ' + quote(bridge) + ' "$@"\n', 0o700);
  return command;
}

/** 不同 WSL/SSH 窗口不共享 VS Code 设置。仅在这个 CODEX_HOME 已明确启用桥接时，
 * 允许中转端在冷启动时找到同一个后台。不能凭遗留的 launcher 文件判断已启用。 */
export function setBridgeEnabled(enabled: boolean, base = officialDir) {
  const { dir } = endpoint(base);
  const flag = join(dir, 'enabled');
  if (enabled) replace(flag, '1\n');
  else rmSync(flag, { force: true });
}

export function bridgeForProject(executable?: string, base = officialDir) {
  if (process.platform !== 'linux') return;
  try {
    const { dir } = endpoint(base);
    if (readFileSync(join(dir, 'enabled'), 'utf8') !== '1\n') return;
    const installed = JSON.parse(readFileSync(join(dir, 'cli.json'), 'utf8'));
    if (executable && resolve(executable) !== installed.executable) return;
    const file = join(base, 'codex');
    accessSync(file, constants.X_OK);
    return file;
  } catch { return; }
}
