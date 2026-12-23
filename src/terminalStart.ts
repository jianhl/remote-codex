/** VS Code 集成终端独立入口。只检查或启动服务，不读取提示词、不提交会话操作。 */
import { connectTarget } from './target';
import { message, type State } from './protocol';
import { finishStart, takeStart } from './recovery';

async function start(id: string) {
  const target = takeStart(id);
  process.env.REMOTE_CODEX_TERMINAL_START = '1';
  console.log('Remote Codex · 正在检查常驻服务', target.host || target.distribution || target.kind, target.folder);
  let resolve!: (state: State | undefined) => void;
  const ready = new Promise<State | undefined>(done => { resolve = done; });
  let notice = '';
  const client = await connectTarget(target, state => {
    notice = state.notice;
    if (state.ready) resolve(state);
  }, () => resolve(undefined));
  const timer = setTimeout(() => resolve(undefined), 45000);
  try {
    const state = await ready;
    if (!state) throw new Error(notice || '服务未就绪，请检查执行主机的 Codex 安装和启动日志。');
    console.log('Remote Codex · 服务已就绪', state.executionHost, state.cwd, 'PID', state.pid);
  } finally {
    clearTimeout(timer);
    client.dispose();
  }
}

const id = process.argv[2];
void start(id).then(() => finishStart(id), e => {
  const error = message(e);
  console.error('Remote Codex · ' + error);
  process.exitCode = 1;
  if (/^[a-f0-9]{32}$/.test(id)) finishStart(id, error);
});
