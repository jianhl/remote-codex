/**
 * 用短命 Node 进程扮演远程工作区宿主。每次操作结束就完全退出，
 * 下一次通过 wsl.exe 或 ssh 进入时不可能复用上次的 JS 内存。
 */
import { join } from 'node:path';
import { Client } from '../src/client';
import { projectPaths } from '../src/paths';
import type { Action, Query, State } from '../src/protocol';
import { until } from './fixture';

async function main() {
  const [, , folder, executable, encoded] = process.argv;
  const action: Action | Query | null = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  let state: State | undefined;
  const client = await Client.connect(projectPaths(folder), data => { state = data; }, () => {},
    () => ({ executable, agentFile: join(__dirname, '../dist/agent.cjs') }));
  try {
    await until(() => state?.ready, '常驻进程初始化');
    const answer = action ? await client.send(action) : undefined;
    console.log(JSON.stringify({ state, answer, hostPid: process.pid }));
  } finally {
    client.dispose();
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
