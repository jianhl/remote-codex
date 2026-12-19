import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { endpoint, officialDir } from './runtime';
import { version } from './protocol';

/** 只允许管理本扩展为当前用户、当前 CODEX_HOME 启动的服务。不能根据进程名批量停服。 */
export function serverPid(base = officialDir) {
  const { dir, socket } = endpoint(base);
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (readlinkSync('/proc/' + name + '/cwd') !== dir) continue;
      const args = readFileSync('/proc/' + name + '/cmdline', 'utf8').split('\0');
      if (args.includes('app-server') && args.includes('--listen')
          && args[args.indexOf('--listen') + 1] === 'unix://' + socket) return Number(name);
    } catch { /* 进程已结束或不属于当前用户。 */ }
  }
}

/** 维护客户端只执行只读查询。任何查询超时或状态无法识别时都放弃停服，不尝试自动审批。 */
async function checkIdle(socket: string) {
  const ws = new WebSocket('ws+unix://' + socket + ':/', { handshakeTimeout: 4000, perMessageDeflate: false });
  let seq = 0;
  let fail: ((reason: Error) => void) | undefined;
  ws.on('error', err => fail?.(err));
  ws.on('close', () => fail?.(new Error('维护连接已断开')));
  try {
    await new Promise<void>((resolve, reject) => { fail = reject; ws.once('open', resolve); });
    const call = <T>(method: string, params: object) => new Promise<T>((resolve, reject) => {
      const id = ++seq;
      const done = () => {
        clearTimeout(timer);
        ws.off('message', receive);
        fail = undefined;
      };
      const receive = (data: WebSocket.RawData) => {
        const r = JSON.parse(data.toString());
        if (r.method || r.id !== id) return;
        done();
        if (r.error) reject(new Error(r.error.message));
        else resolve(r.result);
      };
      fail = e => { done(); reject(e); };
      const timer = setTimeout(() => fail?.(new Error('无法确认后台是否空闲')), 5000);
      ws.on('message', receive);
      ws.send(JSON.stringify({ method, params, id }));
    });
    await call('initialize', { clientInfo: { name: 'remote_codex_maintenance', version },
      capabilities: { experimentalApi: true } });
    ws.send(JSON.stringify({ method: 'initialized', params: {} }));
    let cursor: string | null = null;
    do {
      type Page = { data: string[]; nextCursor: string | null };
      const page: Page = await call<Page>('thread/loaded/list', { cursor, limit: 100 });
      for (const threadId of page.data) {
        const result = await call<{ thread: { status: { type: string } } }>('thread/read', { threadId, includeTurns: false });
        if (!['idle', 'notLoaded'].includes(result.thread.status.type))
          throw new Error('仍有会话在运行、等待审批或状态异常，已取消停服。');
      }
      cursor = page.nextCursor;
    } while (cursor);
  } finally { ws.terminate(); }
}

export async function stopIdle(base = officialDir) {
  const pid = serverPid(base);
  if (!pid) return false;
  await checkIdle(endpoint(base).socket);
  if (pid !== serverPid(base)) throw new Error('后台进程已经改变，请重新检查。');
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50; i++) {
    await wait(100);
    if (serverPid(base) !== pid) return true;
  }
  throw new Error('已请求停止，正在等待 Codex 自行退出。');
}
