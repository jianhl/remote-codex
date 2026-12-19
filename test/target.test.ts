import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectTarget, relayCommand } from '../src/target';
import { findCodex } from '../src/executable';
import { pipeToken } from '../src/paths';
import { name, publisher } from '../package.json';

test('Windows 本地盘符默认共享 WSL，UNC 自动选择实际发行版，设置原生或未安装 WSL 时用本机', () => {
  const folder = 'C:\\demo 中文';
  assert.equal(selectTarget(folder, {}, true, true).kind, 'wsl');
  assert.equal(selectTarget(folder, {}, true, false).kind, 'native');
  assert.equal(selectTarget(folder, { backend: 'native' }, true, true).kind, 'native');
  assert.equal(selectTarget(folder, { executable: 'D:\\cli\\codex.exe' }, true, true).kind, 'native');
  for (const server of ['wsl$', 'wsl.localhost']) {
    const path = '\\\\' + server + '\\Ubuntu-24.04\\home\\demo\\project';
    const target = selectTarget(path, { distribution: 'other' }, true, true);
    assert.equal(target.distribution, 'Ubuntu-24.04');
    assert.equal(target.convert, true);
  }
});

test('只精确匹配本机工程，SSH 参数使用固定命令，带空格或引号的项目路径不进入脚本', () => {
  const folder = "C:\\Work\\架构";
  const mapping = { localFolder: 'c:/work/架构', sshHost: 'trusted-alias', remoteFolder: "/data/a '中文' & $folder" };
  const config = { mappings: [mapping] };
  assert.equal(selectTarget(folder + '-other', config, true, true).kind, 'wsl');
  const target = selectTarget(folder, config, true, true);
  assert.equal(target.kind, 'ssh');
  const command = relayCommand(target, false, '/unused');
  assert.equal(command.args.at(-2), 'trusted-alias');
  assert.ok(command.args.includes('StrictHostKeyChecking=yes'));
  assert.ok(command.args.at(-1)?.includes('/extensions/' + publisher + '.' + name + '-*/dist/relay.cjs'));
  assert.ok(!command.args.join(' ').includes(mapping.remoteFolder));
  assert.throws(() => selectTarget(folder, { mappings: [{ ...mapping, sshHost: '-option' }] }, true, true), /sshHost/);
  assert.throws(() => selectTarget(folder, { mappings: [{ ...mapping, remoteFolder: '../other' }] }, true, true), /绝对路径/);
});

test('没有 PATH 或 VS Code 未启用官方扩展时仍按已安装清单查找 CLI，忽略无效目录', t => {
  const home = mkdtempSync(join(tmpdir(), 'codex-discovery-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'extensions');
  const name = 'openai.chatgpt-2.0.1-linux-x64';
  const folder = join(root, name, 'bin', 'linux-' + (process.arch === 'arm64' ? 'aarch64' : 'x86_64'));
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'codex');
  const options = { home, path: '', extensionRoots: [root] };
  assert.throws(() => findCodex(options), /未找到/);
  writeFileSync(file, 'test', { mode: 0o700 });
  writeFileSync(join(root, 'extensions.json'), JSON.stringify(['../wrong', name].map(relativeLocation =>
    ({ relativeLocation, identifier: { id: 'openai.chatgpt' } }))));
  assert.equal(findCodex(options), file);
  assert.throws(() => findCodex({ ...options, setting: 'path/codex' }), /绝对路径/);
  assert.equal(pipeToken(home), pipeToken(home));
  assert.notEqual(pipeToken(root), pipeToken(home));
});
