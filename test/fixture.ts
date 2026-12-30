/**
 * 仅替代模型 HTTP 端点。初始化、流事件、工具调用、审批、沙箱、线程落盘均由真实 Codex 完成。
 * 闸门让测试可以先确认 VS Code / SSH 已退出，再从模型端发出命令或最终答案。
 */
import { findCodex } from '../src/executable';
import { createServer, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export async function until<T>(get: () => T | undefined | null | false, description: string, timeout = 20000) {
  const limit = Date.now() + timeout;
  while (Date.now() < limit) {
    const value = get();
    if (value) return value;
    await sleep(60);
  }
  throw new Error('等待超时，' + description);
}

function sse(res: ServerResponse, payload: object) {
  res.write('data: ' + JSON.stringify(payload) + '\n\n');
}

function finish(res: ServerResponse, approval: boolean, patch?: string, ask = false, responseText?: string, image?: string) {
  const id = randomUUID();
  const text = responseText ?? ('离线执行完成 · ' + id.slice(0, 8));
  // 让真实 App Server 执行文件操作，同时可以验证历史恢复时保存的补丁格式。
  const item = image ? {
    type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: 'view_image',
    arguments: JSON.stringify({ path: image }),
  } : ask ? {
    type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: 'request_user_input',
    arguments: JSON.stringify({ questions: [{ id: 'style', header: '格式', question: '报告使用哪种格式？',
      options: [{ label: '简短', description: '只显示结论' }, { label: '详细', description: '包括测试过程' }] }] }),
  } : patch ? {
    type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: 'exec_command',
    arguments: JSON.stringify({ cmd: "apply_patch <<'PATCH'\n" + patch + "\nPATCH" }),
  } : approval ? {
    type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: 'exec_command',
    arguments: JSON.stringify({
      cmd: 'printf "remote-codex-approved" > approved.txt',
      sandbox_permissions: 'require_escalated', justification: '是否允许写入测试标记 approved.txt？',
    }),
  } : {
    type: 'message', id: 'msg_' + id, role: 'assistant', phase: 'final_answer',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  sse(res, { type: 'response.output_item.added', output_index: 0,
    item: item.type === 'function_call' ? item : { ...item, content: [] } });
  if (item.type === 'message') {
    for (const delta of [text.slice(0, 5), text.slice(5)]) {
      sse(res, { type: 'response.output_text.delta', delta, item_id: item.id, output_index: 0, content_index: 0 });
    }
  }
  sse(res, { type: 'response.output_item.done', output_index: 0, item });
  sse(res, { type: 'response.completed', response: { id: 'resp_' + id, status: 'completed', output: [item] } });
  res.end();
  return text;
}

export async function createFixture() {
  const windows = process.platform === 'win32';
  const cli = findCodex({ setting: process.env.RC_CODEX });
  const dir = mkdtempSync(join(homedir(), '.remote-codex-test-'));
  const cwd = join(dir, 'project');
  const home = join(dir, 'codex-home');
  const executable = windows ? cli : join(dir, 'codex');
  mkdirSync(cwd);
  mkdirSync(home, { mode: 0o700 });
  const gates: ServerResponse[] = [];
  let count = 0;
  let titles = 0;
  let lastModel: { model?: string; effort?: string; tier?: string } = {};
  let lastInput = { plan: false, image: false, projectFile: false };
  let ide = { path: false, selection: false, tabs: false, untrusted: false };
  let next: 'wait' | 'answer' | 'approval' = 'wait';
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/responses')) {
      res.writeHead(404).end();
      return;
    }
    // 只保留本地测试端点实际收到的模型参数，不记录提示词、指令或命令输出。
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (!req.headers['content-encoding']) {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      // 标题请求独立计数和应答，不占用主任务的闸门或覆盖待检查的模型、选区等参数。
      if (body.text?.format?.schema?.properties?.title?.type === 'string') {
        titles++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        sse(res, { type: 'response.created', response: { id: 'resp_' + randomUUID(), status: 'in_progress' } });
        const input = JSON.stringify(body.input);
        const title = input.includes('其他工作区任务') ? '整理其他工作区任务'
          : input.includes('第二条会话') ? '整理第二个项目' : '核对项目发布进度';
        finish(res, false, undefined, false, JSON.stringify({ title }));
        return;
      }
      lastModel = { model: body.model, effort: body.reasoning?.effort, tier: body.service_tier };
      // 只检查内置模式和测试文件是否真的抵达模型端，避免把请求内容写入日志。
      const input = JSON.stringify(body.input);
      // 只比对测试标记，不把请求内容或工作区选区写入日志。
      ide = { path: input.includes('Active file: src/one.ts'), selection: input.includes('ide-selection-marker'),
        tabs: input.includes('two.ts: src/two.ts'), untrusted: input.includes('ide_context') };
      lastInput = { plan: /# Plan Mode|in Plan mode/i.test(input), image: input.includes('"input_image"'),
        projectFile: input.includes('菜单检查.txt') };
    }
    count++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    sse(res, { type: 'response.created', response: { id: 'resp_' + randomUUID(), status: 'in_progress' } });
    const behavior = next;
    next = 'answer';
    if (behavior === 'wait') {
      gates.push(res);
      // 中断任务会直接断开 HTTP 流。移除失效闸门，下一轮才能准确释放自己的请求。
      res.once('close', () => {
        const index = gates.indexOf(res);
        if (index >= 0) gates.splice(index, 1);
      });
    }
    else finish(res, behavior === 'approval');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试端口不可用');
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  // 使用独立 CODEX_HOME 和本地提供商，不读取现有登录信息，CLI 路径可以包含空格。
  process.env.REMOTE_CODEX_HOME = home;
  // 测试提供商只监听本机。WSL 重新进入发行版时可能重新注入系统代理。
  const loopback = '127.0.0.1,localhost';
  if (windows) {
    process.env.NO_PROXY = loopback;
    // Windows 测试运行在独立进程中。用原生 exe 和隔离的 CODEX_HOME，不加载日常账号。
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID']) delete process.env[key];
  } else writeFileSync(executable, `#!/bin/sh
unset OPENAI_API_KEY CODEX_API_KEY CODEX_THREAD_ID CODEX_SESSION_ID CODEX_INTERNAL_ORIGINATOR_OVERRIDE
export NO_PROXY=${loopback} no_proxy=${loopback}
export CODEX_HOME=${quote(home)}
exec ${quote(cli)} "$@"
`, { mode: 0o700 });
  writeFileSync(join(home, 'config.toml'), `model = "gpt-5.4"
model_provider = "loopback"
check_for_update_on_startup = false
[features]
# 显式开启测试场景所需能力。工作台遵循执行端配置，不能单独为某个界面修改实验功能。
step_model_switching = true
default_mode_request_user_input = true
plugins = false
remote_plugin = false
[model_providers.loopback]
name = "Local test"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`);
  return {
    dir, cwd, executable,
    get count() { return count; },
    get titles() { return titles; },
    get ide() { return ide; },
    get lastModel() { return lastModel; },
    get lastInput() { return lastInput; },
    setNext(value: typeof next) { next = value; },
    waitRequest: () => until(() => gates.length > 0, '真实 Codex 访问本地 Responses'),
    viewImage(path: string) {
      const res = gates.shift();
      if (!res) throw new Error('没有等待图片操作的请求');
      finish(res, false, undefined, false, undefined, path);
    },
    ask() {
      const res = gates.shift();
      if (!res) throw new Error('没有等待提问的请求');
      finish(res, false, undefined, true);
    },
    release(approval = false, patch?: string, responseText?: string) {
      const res = gates.shift();
      if (!res) throw new Error('没有挂起的模型请求');
      return finish(res, approval, patch, false, responseText);
    },
    close() { server.close(); server.closeAllConnections(); },
  };
}
