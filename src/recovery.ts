import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ensurePrivate } from './paths';
import type { Target } from './target';

function startName(id: string) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('终端启动请求无效。');
  return 'start-' + id;
}
function startDirectory(id: string, home: string) {
  return join(home, '.remote-codex', startName(id));
}

/** 仅保存这一次启动所需的目标。终端参数中只有扩展入口和随机 ID。 */
export function stageStart(target: Target, bundle: string, home = homedir()) {
  const id = randomBytes(16).toString('hex');
  const dir = startDirectory(id, home);
  const helper = join(bundle, 'terminalStart.cjs');
  const { kind, local, folder, convert, host, distribution, relayPath, workspace, settings } = target;
  const request: Target = { kind, local, folder, convert, host, distribution, relayPath, workspace,
    settings: { executable: settings.executable, bundled: kind === 'native' ? settings.bundled : undefined,
      analytics: settings.analytics,
      sshConfig: kind === 'ssh' ? settings.sshConfig : undefined } };
  ensurePrivate(join(home, '.remote-codex'));
  mkdirSync(dir, { mode: 0o700 });
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  try {
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ target: request,
      profile: process.env.REMOTE_CODEX_HOME, loginHome: kind === 'native' ? process.env.CODEX_HOME : undefined,
      expires: Date.now() + 90000 }), { mode: 0o600 });
    return { id, helper, dispose, async wait(signal: AbortSignal, closed = () => false) {
      const until = Date.now() + 90000;
      while (!signal.aborted && Date.now() < until) {
        try {
          const result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
          if (!result.ready) throw new Error(result.error || 'VS Code 终端未能启动常驻服务。');
          return;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        if (closed()) throw new Error('VS Code 终端已关闭，常驻服务未能启动。');
        await delay(300, undefined, { signal });
      }
      throw new Error('终端启动未完成，请检查执行端连接和启动日志。');
    } };
  } catch (e) {
    dispose();
    throw e;
  }
}

export function takeStart(id: string, home = homedir()) {
  const dir = startDirectory(id, home);
  const file = join(dir, 'running.json');
  renameSync(join(dir, 'request.json'), file);
  const { target, profile, loginHome, expires } = JSON.parse(readFileSync(file, 'utf8'));
  if (Date.now() >= expires) throw new Error('终端启动请求已过期。');
  if (profile) process.env.REMOTE_CODEX_HOME = profile;
  else delete process.env.REMOTE_CODEX_HOME;
  // 对远程窗口，native 就是当前 WSL/SSH 宿主。本地映射不能把客户端登录路径带到另一台主机。
  if (target.kind === 'native') {
    if (loginHome) process.env.CODEX_HOME = loginHome;
    else delete process.env.CODEX_HOME;
  }
  return target as Target;
}

export function finishStart(id: string, error?: string, home = homedir()) {
  const dir = startDirectory(id, home);
  const file = join(dir, 'result.tmp');
  try {
    writeFileSync(file, JSON.stringify({ ready: !error, error }), { mode: 0o600 });
    renameSync(file, join(dir, 'result.json'));
  } catch (e) {
    // 窗口可能在服务启动期间关闭或切换了工程。
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}
