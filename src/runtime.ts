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
  replace(bridge, readFileSync(bundle));
  replace(join(base, 'cli.json'), JSON.stringify({ executable, version }));
  replace(command, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(bridge) + ' "$@"\n', 0o700);
  return command;
}
