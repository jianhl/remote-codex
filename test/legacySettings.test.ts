import { test } from 'node:test';
import assert from 'node:assert/strict';
import { removeLegacyLauncher } from '../src/legacySettings';

const key = 'chatgpt.cliExecutable';
const launcher = '/home/demo/.remote-codex/official/codex';
const backup = 'official.previous.' + launcher;

function fixture(globalValue: unknown, saved?: object) {
  const entries = new Map<string, unknown>();
  if (saved) entries.set(backup, saved);
  const state = {
    get<T>(name: string) { return entries.get(name) as T; },
    async update(name: string, value: unknown) {
      if (value === undefined) entries.delete(name);
      else entries.set(name, value);
    },
  };
  const writes: unknown[] = [];
  let reads = 0;
  const config = {
    inspect<T>(section: string) {
      assert.equal(section, key);
      reads++;
      return { key, globalValue: globalValue as T, workspaceValue: launcher as T };
    },
    async update(section: string, value: unknown, global?: unknown) {
      assert.equal(section, key);
      assert.equal(global, true);
      writes.push(value);
      globalValue = value;
    },
  };
  return { run: () => removeLegacyLauncher(state, () => config), entries, writes, config, get reads() { return reads; } };
}

test('旧启动器在首次激活时恢复原值，原来未设置或没有备份时删除该项', async () => {
  for (const saved of [undefined, {}, { value: null }, { value: '/opt/bin/codex' }, { value: launcher }]) {
    const f = fixture(launcher, saved);
    await f.run();
    assert.deepEqual(f.writes, [saved?.value === launcher ? undefined : saved?.value]);
    assert.ok(!f.entries.has(backup));
    const reads = f.reads;
    await f.run();
    assert.equal(f.reads, reads);
    assert.equal(f.writes.length, 1);
  }
});

test('不碰工作区设置、用户自选 CLI、相似文件名及配置变化', async () => {
  for (const value of [undefined, null, '', '/opt/codex', launcher + '-custom', launcher.slice(1),
    '/home/demo/../demo/.remote-codex/official/codex', '/home/demo/other/official/codex']) {
    const f = fixture(value, { value: '/prior' });
    await f.run();
    assert.deepEqual(f.writes, []);
    assert.ok(f.entries.has(backup));
  }
  const f = fixture(launcher);
  let count = 0;
  f.config.inspect = <T>() => ({ key, globalValue: (++count === 1 ? launcher : '/changed') as T, workspaceValue: launcher as T });
  await f.run();
  assert.deepEqual(f.writes, []);
});

test('写入失败时保留备份，下一次激活仍可恢复', async () => {
  const f = fixture(launcher, { value: '/prior' });
  const update = f.config.update;
  f.config.update = async () => { throw new Error('只读'); };
  await assert.rejects(f.run(), /只读/);
  assert.ok(f.entries.has(backup));
  f.config.update = update;
  await f.run();
  assert.deepEqual(f.writes, ['/prior']);
});
