/**
 * 官方插件模式。官方 UI 仍然使用它自己的完整协议。这里只做 JSONL 与 Unix WebSocket
 * 的传输转换，不重写请求 ID、不拦截审批、不记录消息正文。每个窗口一条独立的连接。
 */
import { spawn } from 'node:child_process';
import { endpoint } from './runtime';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { detached } from './client';
import { ensurePrivate } from './paths';
import { message } from './protocol';

const args = process.argv.slice(2);

// 每个 CODEX_HOME 独立一个官方后台，隔离不同登录和测试环境。实际工程目录仍由官方会话决定。
const { dir, socket, log } = endpoint(__dirname);
const configFile = join(dir, 'cli.json');

function connect(): Promise<WebSocket> {
  // 这是 Codex 内置的本地控制套接字。整个路径中没有额外 TCP 服务或公网端口。
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws+unix://' + socket + ':/', {
      handshakeTimeout: 4000, perMessageDeflate: false, maxPayload: 128 * 1024 * 1024,
    });
    ws.once('error', reject);
    ws.once('open', () => { ws.off('error', reject); resolve(ws); });
  });
}

async function openServer(executable: string) {
  ensurePrivate(dir);
  try { return await connect(); }
  catch (e) {
    if (!['ENOENT', 'ECONNREFUSED'].includes((e as NodeJS.ErrnoException).code!)) throw e;
  }
  // 旧版本刚被市场移除时，已有服务仍可连接。只有需要启动进程才要求该文件存在。
  if (!existsSync(executable)) throw new Error('请重新运行“启用官方界面常驻”以刷新 CLI 路径。');
  let failure: Error | undefined;
  // 保留官方传入的配置参数，唯一变动是让 app-server 自己持有持久的监听端点。
  const pass = args.filter(arg => arg !== '--stdio' && arg !== '--listen=stdio://');
  const i = pass.indexOf('--listen');
  if (i >= 0) pass.splice(i, 2);
  await detached({ dir, log }, ['/usr/bin/flock', '-n', '-F', join(dir, 'lock'), executable,
    ...pass, '--listen', 'unix://' + socket], e => { failure = e; });
  for (let n = 0; n < 120; n++) {
    await delay(80);
    try { return await connect(); }
    catch { if (failure && n > 12) break; }
  }
  throw new Error('无法启动官方常驻服务，请检查 Codex 版本和 ' + log);
}

async function main() {
  if (!existsSync(configFile)) throw new Error('当前 CODEX_HOME 尚未配置启动器，请在对应窗口重新启用官方界面常驻。');
  const { executable } = JSON.parse(readFileSync(configFile, 'utf8')) as { executable: string };
  const command = args.indexOf('app-server');
  const listen = args.indexOf('--listen');
  if (command < 0 || (listen >= 0 && args[listen + 1] !== 'stdio://')
      || args.some(x => x.startsWith('--listen=') && x !== '--listen=stdio://') || args.includes('--help')
      || ['daemon', 'proxy', 'generate-ts', 'generate-json-schema'].includes(args[command + 1])) {
    // 版本探测、登录等普通 CLI 调用保持原行为。
    const child = spawn(executable, args, { stdio: 'inherit' });
    child.once('error', e => { console.error(e.message); process.exitCode = 1; });
    child.once('exit', code => { process.exitCode = code ?? 1; });
    return;
  }
  const ws = await openServer(executable);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let finished = false;
  const detach = () => {
    if (finished) return;
    finished = true;
    // 只关闭本窗口对应的客户端。App Server 会继续运行任务，重连时由其原生机制恢复事件和审批。
    lines.close();
    process.stdin.destroy();
    ws.terminate();
  };
  lines.on('line', line => {
    if (ws.readyState !== WebSocket.OPEN || !line.trim()) return;
    ws.send(line, err => { if (err) detach(); });
  });
  ws.on('message', data => {
    if (!process.stdout.write(data.toString() + '\n')) {
      ws.pause();
      process.stdout.once('drain', () => ws.resume());
    }
  });
  ws.on('error', detach);
  ws.on('close', detach);
  process.stdout.on('error', detach);
  process.stdin.on('error', detach);
  lines.on('close', detach);
  process.on('SIGTERM', detach);
  process.on('SIGINT', detach);
}

void main().catch(e => { console.error(message(e)); process.exitCode = 1; });
