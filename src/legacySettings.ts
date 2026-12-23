import { posix } from 'node:path';
import type { Memento, WorkspaceConfiguration } from 'vscode';

const migrated = 'migrations.removeLegacyLauncher';
const key = 'chatgpt.cliExecutable';

// 旧版只在 Linux 写入绝对路径。应用级设置可能留在另一台 Windows / macOS 客户端上。
function legacyLauncher(value: unknown): value is string {
  return typeof value === 'string' && posix.isAbsolute(value) && posix.normalize(value) === value
    && value.endsWith('/.remote-codex/official/codex');
}

/** 只在首次激活时撤销旧版写入。无需加载标准插件，也不监听其后续设置变化。 */
export async function removeLegacyLauncher(state: Pick<Memento, 'get' | 'update'>,
  configuration: () => Pick<WorkspaceConfiguration, 'inspect' | 'update'>) {
  if (state.get(migrated)) return;
  const launcher = configuration().inspect(key)?.globalValue;
  if (legacyLauncher(launcher)) {
    const backup = 'official.previous.' + launcher;
    const saved = state.get<{ value?: unknown }>(backup)?.value;
    // 没有备份或原来未设置时删除该项。显式 null 和自定义路径按原值恢复。
    const previous = saved === null || typeof saved === 'string' && !legacyLauncher(saved) ? saved : undefined;
    const current = configuration();
    if (current.inspect(key)?.globalValue !== launcher) return;
    await current.update(key, previous, true);
    await state.update(backup, undefined);
  }
  await state.update(migrated, true);
}
