// 在 Windows 或其 WSL 中均可运行。仅在临时目录放入测试包，避免把测试代码带入 VSIX。
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const windows = process.platform === 'win32';
const locate = (file, ...args) => execFileSync(file, args, { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
const node = windows ? process.execPath : locate('wslpath', '-u', locate('where.exe', 'node.exe'));
const dir = mkdtempSync(join(tmpdir(), 'rc-native-'));
try {
  await build({ entryPoints: { agent: 'src/agent.ts', windows: 'test/windows.ts' }, bundle: true, platform: 'node',
    outdir: dir, outExtension: { '.js': '.cjs' } });
  const file = join(dir, 'windows.cjs');
  execFileSync(node, [windows ? file : locate('wslpath', '-w', file)], { stdio: 'inherit', timeout: 90000 });
} finally { rmSync(dir, { recursive: true, force: true }); }
