import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, delimiter, join } from 'node:path';
import { homedir } from 'node:os';
import { codexHome, codexEnvironment, checkCodexHome, linkCodexLogin } from './codexRuntime';
import { ensurePrivate } from './paths';
import { createInterface } from 'node:readline';
import { version, type Entry, type FileChange, type Goal, type Id, type Question } from './protocol';

/** 工作台只有在宿主开启遥测时才沿用该启动选项，CLI 的显式配置仍然优先。 */
export function appServerArgs(analytics = false) {
  return ['-c', 'features.code_mode_host=true', '-c', 'features.windows_sandbox_service=true', 'app-server',
    ...(analytics ? ['--analytics-default-enabled'] : [])];
}

// 保留真实客户端标识，让服务端能够区分独立连接。声明支持必须本人确认的审批。
export const clientName = 'remote_codex_vscode';
export const clientCapabilities = {
  experimentalApi: true, requiredHumanApproval: true, requestAttestation: false,
  extensions: { 'openai/elicitation': { form: {} } }, mcpServerOpenaiFormElicitation: true,
};

// 只描述本扩展用到的 v2 字段。新增通知允许透传，升级 CLI 时无须打包整套生成类型。
export interface WireItem {
  questions?: Entry['questions'] | null;
  type: string; id: string; phase?: string; text?: string; command?: string; aggregatedOutput?: string;
  clientId?: string | null;
  cwd?: string; durationMs?: number | null;
  startedAtMs?: number | null;
  content?: { type: string; text?: string; url?: string; path?: string }[]; changes?: FileChange[];
  path?: string;
  savedPath?: string | null;
  result?: string | { content?: unknown[] } | null;
  contentItems?: unknown[] | null;
  output?: unknown;
  name?: string;
  status?: string; tool?: string; server?: string; exitCode?: number | null;
}
export interface WireTurn {
  id: string; status: 'inProgress' | 'completed' | 'failed' | 'interrupted';
  startedAt?: number; completedAt?: number; durationMs?: number;
  items?: WireItem[]; error?: { message: string } | null;
}
export interface WireAccess {
  activePermissionProfile?: { id: string } | null;
  approvalPolicy?: unknown;
  approvalsReviewer?: string;
  sandboxPolicy?: { type: string };
  sandbox?: { type: string };
}
export interface ThreadResult extends WireAccess {
  collaborationMode?: { mode: string } | null;
  disabledPluginIds?: string[];
  model: string;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  thread: { id: string; cwd: string; source?: string; originator?: string | null; model?: string | null; reasoningEffort?: string | null;
    name?: string | null; preview?: string; path?: string | null; status?: { type: string } };
}
export interface Params {
  threadName?: string;
  threadSettings?: WireAccess & { model: string; effort: string | null; serviceTier: string | null;
    collaborationMode?: { mode: string }; disabledPluginIds?: string[] };
  goal?: Goal;
  kind?: string;
  availableDecisions?: unknown[] | null;
  questions?: Question[];
  isBlocking?: boolean;
  mode?: string; message?: string; serverName?: string; url?: string;
  requestedSchema?: unknown; _meta?: { autoResolutionMs?: number } | null;
  threadId?: string; turnId?: string; itemId?: string; turn?: WireTurn; item?: WireItem;
  changes?: FileChange[];
  delta?: string; requestId?: Id; error?: { message: string }; willRetry?: boolean;
  tokenUsage?: { last: { totalTokens: number }; modelContextWindow: number | null };
  plan?: { step: string; status: string }[];
  cwd?: string; command?: string; grantRoot?: string; reason?: string;
  networkApprovalContext?: unknown; additionalPermissions?: unknown; permissions?: unknown;
}
export interface Rpc {
  readonly codexHome?: string;
  readonly loginRemoved?: boolean;
  request<T>(method: string, params: object, timeoutMs?: number): Promise<T>;
  reply(id: Id, result: object): void;
  unsupported(id: Id, method: string): void;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

/**
 * 每个项目只有这条 stdio 连接。它的生命周期属于常驻进程，和编辑器连接数无关。
 * Codex 省略 jsonrpc 字段。服务端请求也有 id，因此必须先看 method 再查等待表。
 */
export class AppServer implements Rpc {
  readonly codexHome = codexHome();
  private readonly sharedLogin?: string;
  private hadLogin: boolean;
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly requests = new Map<Id, Pending>();
  private sequence = 0;
  private closed = false;

  constructor(executable: string, cwd: string,
    onEvent: (method: string, params: Params, id?: Id) => void,
    private readonly onExit: (reason: string) => void, analytics = false) {
    ensurePrivate(join(homedir(), '.remote-codex'), this.codexHome);
    this.sharedLogin = linkCodexLogin(this.codexHome);
    this.hadLogin = !!this.sharedLogin && existsSync(this.sharedLogin);
    const env = codexEnvironment(this.codexHome);
    // npm 的 codex 可能通过 /usr/bin/env node 启动，确保能够找到同一安装目录的解释器。
    const bin = dirname(executable);
    if ((process.platform !== 'win32' && bin.includes('/.nvm/versions/node/')) ||
        (process.platform === 'darwin' && ['/opt/homebrew/bin', '/usr/local/bin'].includes(bin)))
      env.PATH = [bin, env.PATH].filter(Boolean).join(delimiter);
    // 非登录的 WSL / SSH 可能只通过绝对路径启动了 Node。为 npm 启动器和包装脚本
    // 补上当前宿主的解释器，优先保留执行端原有的选择。
    if (process.platform === 'linux' && basename(process.execPath) === 'node') {
      const hostBin = dirname(process.execPath);
      const path = env.PATH || '/usr/bin:/bin';
      if (!path.split(delimiter).includes(hostBin)) env.PATH = path + delimiter + hostBin;
    }
    this.proc = spawn(executable, appServerArgs(analytics), { cwd, env, stdio: 'pipe', shell: false, windowsHide: true });
    // 始终消费 stderr，避免管道写满阻塞 Codex。仅保留末尾的诊断，不写入聊天记录。
    let diagnostic = '';
    this.proc.stderr.setEncoding('utf8').on('data', chunk => {
      diagnostic = (diagnostic + chunk).slice(-1200);
    });
    this.proc.on('error', e => this.fail(e.message));
    this.proc.stdin.on('error', e => this.fail(e.message));
    this.proc.on('close', (code, signal) =>
      this.fail(`Codex 已退出（${signal ?? code}）${diagnostic}`));

    // readline 会跨 chunk 组装 UTF-8 行，不能假设一次 data 等于一个事件。
    const lines = createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (!line.trim() || this.closed) return;
      try {
        const packet = JSON.parse(line);
        if (typeof packet.method === 'string') {
          onEvent(packet.method, packet.params ?? {}, packet.id);
          return;
        }
        const pending = this.requests.get(packet.id);
        if (!pending) return; // 超时后到达的旧响应不能被下一次请求使用
        clearTimeout(pending.timer);
        this.requests.delete(packet.id);
        // 保留标准 RPC 错误码，调用方才能区分旧版没有该方法与组织策略拒绝了具体设置。
        if (packet.error) pending.reject(Object.assign(new Error(packet.error.message), { code: packet.error.code }));
        else pending.resolve(packet.result);
      } catch (e) {
        this.fail(`无法解析 Codex 协议消息，${String(e)}`);
      }
    });
  }

  get pid() { return this.proc.pid; }

  // CLI 在外部执行 logout 后仍可能缓存旧凭据。仅检查曾存在的共享文件，
  // 从未使用文件登录的提供商和自定义环境由 CLI 自行处理。
  get loginRemoved() {
    if (!this.sharedLogin) return false;
    if (!existsSync(this.sharedLogin)) return this.hadLogin;
    this.hadLogin = true;
    return false;
  }

  async initialize(timeoutMs?: number) {
    const info = await this.request<{ codexHome?: string; userAgent?: string }>('initialize', {
      clientInfo: { name: clientName, title: 'Remote Codex', version },
      capabilities: clientCapabilities,
    }, timeoutMs);
    checkCodexHome(this.codexHome, info?.codexHome);
    this.write({ method: 'initialized', params: {} });
    return info?.userAgent?.match(/^[^\s/]+\/(\d[\w.+-]{0,79})(?:\s|$)/)?.[1];
  }

  request<T>(method: string, params: object, timeoutMs = 45000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('App Server 已断开'));
    if (['thread/start', 'turn/start', 'turn/steer', 'thread/goal/set'].includes(method) && this.loginRemoved)
      return Promise.reject(new Error('执行端 Codex 已退出登录。请运行 codex login 后重新提交。'));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error(`${method} 响应超时，请核对任务状态，未自动重发。`));
      }, timeoutMs);
      this.requests.set(id, { resolve: value => resolve(value as T), reject, timer });
      this.write({ id, method, params });
    });
  }

  reply(id: Id, result: object) { this.write({ id, result }); }
  unsupported(id: Id, method: string) {
    this.write({ id, error: { code: -32601, message: `未支持的反向请求 ${method}` } });
  }

  private write(data: object) {
    if (!this.closed) this.proc.stdin.write(JSON.stringify(data) + '\n');
  }
  private fail(reason: string) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.requests.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.requests.clear();
    this.onExit(reason);
  }
  close() {
    this.proc.stdin.end();
    // 先用 EOF 正常关闭，给会话存储留出刷盘时间。
    setTimeout(() => {
      if (this.proc.exitCode === null) this.proc.kill();
    }, 2500).unref();
  }
}
