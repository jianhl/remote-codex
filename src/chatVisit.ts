import type { Client } from './client';
import { idleForUpgrade, needsServiceUpgrade, type Answer, type State } from './protocol';
import { connectTarget, type Target } from './target';
import { sameProject } from './workspace';

export interface Visit {
  target: Target;
  client: Client;
  state: State;
}

type Location = Extract<Answer, { type: 'locate' }>;

/** 复用当前执行主机与账号。这里的目录和工作区只来自服务核验后的 thread/read，
 * 不能沿用源窗口的盘符转换、文件映射或编辑器上下文。 */
function visitTarget(home: Target, { cwd, workspace }: Location): Target {
  const folder = workspace?.roots[0] ?? cwd;
  return { kind: home.kind, settings: home.settings, host: home.host, distribution: home.distribution,
    relayPath: home.relayPath, folder, local: folder, workspace };
}

/** 目标客户端独立检查归属。切换完成前不向工作台投递这个工程此前的活动线程。 */
export async function visitChat(home: Target, location: Location,
  changed: (visit: Visit, previous: State) => void, closed: (visit: Visit) => void, bundle = __dirname,
  upgradePid?: number): Promise<Visit> {
  const target = visitTarget(home, location);
  let visit: Visit | undefined;
  let latest: State | undefined;
  let wake: () => void;
  let disconnected = false;
  const ready = new Promise<void>(resolve => { wake = resolve; });
  const client = await connectTarget(target, state => {
    latest = state;
    if (state.ready) wake();
    if (visit) {
      const previous = visit.state;
      visit.state = state;
      changed(visit, previous);
    }
  }, () => {
    disconnected = true;
    wake();
    if (visit) closed(visit);
  }, false, bundle, upgradePid);
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([ready, new Promise<void>(resolve => { timeout = setTimeout(resolve, 15000); })]);
    if (disconnected || !latest?.ready || !sameProject(latest, location))
      throw new Error('无法连接会话所属的工作区。');
    // 其他目录也可能仍在运行打开即 resume 的旧服务。只在空闲时按已核验的 PID 交接一次。
    if (!upgradePid && needsServiceUpgrade(latest, target.kind !== 'native', target.settings.shared) && idleForUpgrade(latest)) {
      client.dispose();
      return visitChat(home, location, changed, closed, bundle, latest.pid);
    }
    const { threadId } = location;
    const page = await client.send({ type: 'browse', cursor: null, find: threadId });
    if (page?.type !== 'page' || !page.rows.some(row => row.id === threadId))
      throw new Error('在原工作区找不到这条会话，请刷新历史记录。');
    if (latest.threadId !== threadId || latest.writerConflict || latest.historySnapshot)
      await client.send({ type: 'switch', threadId });
    if (disconnected || !latest.ready || latest.threadId !== threadId || !sameProject(latest, location))
      throw new Error('打开会话失败，请重新选择。');
    visit = { target, client, state: latest };
    return visit;
  } catch (error) {
    client.dispose();
    throw error;
  } finally { clearTimeout(timeout); }
}
