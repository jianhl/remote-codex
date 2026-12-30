/** 两次启动分别使用全新的工程、账号目录和会话库。两端之间只传递导出的文件。 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { downloadArchive, uploadArchive } from '../src/archiveTransfer';
import { packArchive, unpackArchive } from '../src/chatArchive';
import { Client } from '../src/client';
import { projectPaths } from '../src/paths';
import { itemPictureQuery, markdownPictureQuery } from '../src/pictureSource';
import type { State, Entry, Task } from '../src/protocol';
import { createFixture, until } from './fixture';

const picture = readFileSync(join(__dirname, 'fixtures/示例.png'));

async function machine(copy?: Buffer) {
  const f = await createFixture();
  const paths = projectPaths(f.cwd);
  let state: State;
  let client: Client;
  const connect = async () => {
    client = await Client.connect(paths, s => { state = s; }, () => {},
      () => ({ executable: f.executable, agentFile: join(__dirname, '../dist/agent.cjs') }));
    await until(() => state?.ready, '服务就绪');
  };
  const stop = async () => {
    await client.send({ type: 'stop' });
    await until(() => !existsSync(paths.socket), '服务退出');
    client.dispose();
  };
  const save = async () => {
    const threadId = state.threadId!;
    const result = await client.send({ type: 'exportArchive', threadId });
    assert.ok(result?.type === 'exportArchive');
    assert.equal(result.missing, 0);
    assert.deepEqual(result.external, []);
    const bytes = await downloadArchive(client, result);
    const data = unpackArchive(bytes);
    assert.equal(data.images.size, 1);
    assert.deepEqual([...data.images.values()][0], picture);
    return bytes;
  };

  try {
    await connect();
    if (!copy) {
      const path = join(f.cwd, '上传.png');
      const viewed = join(f.dir, '临时.png');
      writeFileSync(path, picture);
      writeFileSync(viewed, picture);
      await client!.send({ type: 'send', threadId: null, text: '菜单检查.txt',
        attachments: [{ type: 'file', path: '上传.png' }] });
      await f.waitRequest();
      f.setNext('wait');
      f.viewImage(viewed);
      await f.waitRequest();
      f.setNext('wait');
      f.release(false, '*** Begin Patch\n*** Add File: hello.txt\n+历史变更\n*** End Patch');
      await f.waitRequest();
      f.release(false, undefined, '图片预览 ![本地](上传.png)');
      await until(() => !state.turnId && state.tasks[0].entries.some(e => e.kind === 'files'), '实际文件变更');
      rmSync(viewed);
      const bytes = await save();
      await stop();
      return bytes;
    }
    await uploadArchive(client!, copy);
    const threadId = state!.threadId!;
    assert.ok(threadId);
    await stop();
    await connect();
    assert.equal(state!.threadId, threadId);
    assert.equal(state!.historySnapshot, true);
    assert.equal(f.count, 0);
    assert.equal(f.titles, 0);
    assert.ok(!existsSync(join(f.cwd, 'hello.txt')));
    const turn = state!.tasks[0];
    assert.ok(turn.entries.some(e => e.changes?.[0]?.diff.includes('历史变更')));
    assert.ok(!JSON.stringify(turn).includes('base64'));
    const images = turn.entries.filter(e => e.pictures?.length || e.text.includes('![本地]'));
    assert.deepEqual(images.map(e => e.kind), ['user', 'tool', 'assistant']);
    for (const e of images) {
      const ref = { threadId, turnId: turn.id, entryId: e.id, index: 0 };
      const request = e.kind === 'assistant' ? markdownPictureQuery(state!, undefined, ref)
        : itemPictureQuery(state!, undefined, ref);
      const image = await client!.send(request);
      assert.ok(image?.type === 'image' && image.base64 === picture.toString('base64'));
    }
    await client!.send({ type: 'send', threadId, text: '继续' });
    await f.waitRequest();
    assert.equal(f.lastInput.projectFile, true);
    f.release();
    await until(() => !state.turnId && state.tasks.length === 2, '导入后续聊');
    const again = unpackArchive(await save());
    assert.equal(again.turns.length, 2);
    assert.deepEqual(again.turns[0].entries, unpackArchive(copy).turns[0].entries);
    await client!.send({ type: 'deleteChat', threadId });

    // 实际通过服务套接字往返大文件。最早一轮远超一页，后续轮次也超过常驻快照。
    const long = unpackArchive(copy);
    const output = '记录'.repeat(15000);
    const commands: Entry[] = Array.from({ length: 51 }, (_, i) =>
      ({ id: 'cmd-' + i, kind: 'command', status: 'completed', text: 'echo ' + i, output: output + i }));
    long.turns[0].entries.splice(1, 0, ...commands);
    for (let i = 1; i < 55; i++) long.turns.push({ id: 't' + i, status: 'completed',
      entries: [{ id: 'u', kind: 'user', text: '第 ' + i + ' 次追问' }, { id: 'a', kind: 'assistant', text: '确认' }] });
    const packed = packArchive(long);
    assert.ok(packed.length > 4 * 1024 * 1024);
    await uploadArchive(client!, packed);
    const id = state!.threadId!;
    assert.ok(state!.earlierTurns && state!.tasks.length === 40);
    let cursor = state!.historyCursor ?? null;
    let oldest: Task;
    do {
      const page = await client!.send({ type: 'turnHistory', threadId: id, cursor });
      assert.ok(page?.type === 'turnHistory');
      oldest = page.tasks[0];
      cursor = page.next;
    } while (cursor);
    assert.equal(oldest.earlierEntries, true);
    const all = oldest.entries.slice();
    do {
      const page = await client!.send({ type: 'entryHistory', threadId: id, turnId: oldest.id, cursor, before: all[0]?.id });
      assert.ok(page?.type === 'entryHistory');
      all.unshift(...page.entries);
      cursor = page.next;
    } while (cursor);
    assert.deepEqual(all, JSON.parse(JSON.stringify(unpackArchive(packed).turns[0].entries)));
    const roundtrip = unpackArchive(await save());
    assert.deepEqual(roundtrip.turns.map(t => t.entries), unpackArchive(packed).turns.map(t => t.entries));
    assert.equal(f.count, 1);
    console.log('55 轮、51 条超长命令输出、超过 4 MiB 的文件，分页回读及再次导出内容一致。');
    await client!.send({ type: 'deleteChat', threadId: id });
    assert.deepEqual(readdirSync(join(f.dir, 'codex-home', 'chat-archives')), []);
    await stop();
    console.log('工程、Codex 存储和原图全部更换后，附件、历史工具图片、回复图片与补丁可重读，续聊、再导出及删除通过。');
  } finally {
    if (existsSync(paths.socket)) {
      try { await stop(); } catch { client!?.dispose(); }
    }
    f.close();
    await delay(300);
    if (!existsSync(paths.socket)) {
      rmSync(paths.dir, { recursive: true, force: true });
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
}

machine().then(bytes => machine(bytes!)).catch(error => { console.error(error); process.exitCode = 1; });
