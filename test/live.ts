/** 两个客户端共用真实 App Server。回环模型把每一轮停在可控的步骤，核对实际发出的请求。 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '../src/client';
import { projectPaths } from '../src/paths';
import { itemPictureQuery } from '../src/pictureSource';
import type { State } from '../src/protocol';
import { workspaceId } from '../src/workspace';
import { createFixture, until } from './fixture';

async function main() {
  const f = await createFixture();
  const paths = projectPaths(f.cwd);
  const otherRoot = join(f.dir, 'other-workspace');
  mkdirSync(otherRoot);
  const workspace = { id: workspaceId(otherRoot), name: '其他工作区', roots: [otherRoot] };
  const otherPaths = projectPaths(otherRoot, undefined, true, workspace);
  const start = () => ({ executable: f.executable, agentFile: join(__dirname, '../dist/agent.cjs') });
  const users: Client[] = [];
  const states: State[] = [];
  const presence = (visible: boolean, timeoutSeconds = 10) =>
    ({ type: 'presence', approvalMode: 'automatic', visible, timeoutSeconds, decision: 'accept' } as const);
  try {
    for (const i of [0, 1]) {
      users[i] = await Client.connect(paths, s => { states[i] = s; }, () => {}, start);
      await until(() => states[i]?.ready, '常驻服务就绪');
      await users[i].send(presence(true));
    }
    const [a, b] = users;
    const catalog = await a.send({ type: 'models' });
    assert.ok(catalog?.type === 'models');
    const model = catalog.models.find(m => m.efforts.includes('max') && m.tiers?.some(t => t.id === 'priority'));
    assert.ok(model);
    const original = catalog.models.find(m => m.id !== model.id && m.efforts.includes('high'))!;
    await a.send({ type: 'send', text: '第一条会话', threadId: null, access: 'full', model: original.id, effort: 'high' });
    await f.waitRequest();
    const { threadId, turnId } = states[0];
    assert.ok(threadId && turnId);
    assert.equal(states[0].access, 'full');
    assert.equal(f.lastModel.model, original.id);
    await b.send({ type: 'switch', threadId: null });
    f.setNext('wait');
    await b.send({ type: 'send', text: '第二条会话', threadId: null, access: 'ask' });
    await until(() => f.count === 2 && states[0].running?.length === 2, '两条请求同时在途');
    const second = states[1].threadId;
    assert.ok(second && states[1].turnId && second !== threadId);
    assert.equal(states[0].threadId, threadId);
    assert.equal(states[1].access, 'ask');
    assert.equal(states[0].pid, states[1].pid);
    assert.equal(states[0].codexPid, states[1].codexPid);
    const title = '验证两个窗口的标题';
    await b.send({ type: 'rename', threadId, name: title });
    await until(() => states[0].threadTitle === title, '两端同步运行中会话的新标题');
    assert.equal(states[1].threadId, second);
    assert.equal(states[1].running?.find(row => row.id === threadId)?.title, title);
    await b.send({ type: 'switch', threadId });
    assert.equal(states[1].threadTitle, title);
    assert.equal(states[1].turnId, turnId);
    await b.send({ type: 'switch', threadId: second });
    assert.equal(f.count, 2);
    console.log('同工程两条会话同时运行，窗口独立切换，后台与 Codex PID 一致，未重复提交');

    const change = { type: 'settings', threadId, turnId } as const;
    await a.send({ ...change, model: model.id, effort: 'max', serviceTier: 'priority' });
    assert.equal(states[0].live?.model, model.id, states[0].settingsNote);
    assert.equal(states[0].live?.effort, 'max');
    assert.equal(states[1].model, 'gpt-5.4');
    await a.send({ ...change, access: 'ask' });
    assert.equal(states[0].live?.access, 'full');
    assert.equal(states[0].access, 'ask');
    assert.equal(states[0].turnId, turnId);
    f.ask();
    const question = await until(() => states[0].approvals[0], '收到实际问题');
    assert.ok(question.defaultAnswers?.[0] === '简短');
    assert.ok(Math.abs(question.deadline! - Date.now() - 10000) < 800);
    assert.equal(states[1].approvals.length, 0);
    await until(() => states[1].running?.some(r => r.id === threadId && r.pending === 'question'), '后台问题入口');
    const begin = Date.now();
    await a.send(presence(false));
    await until(() => !states[0].turnId, '另一会话可见时，当前会话最后一个面板隐藏立即答复');
    assert.ok(Date.now() - begin < 4000);
    assert.match(states[0].autoResult ?? '', /无可见工作台.*已提交第 1 项/);
    assert.deepEqual(f.lastModel, { model: model.id, effort: 'max', tier: 'priority' });
    assert.equal(states[0].tasks.length, 1);
    await assert.rejects(a.send({ type: 'answer', token: question.token, answers: ['详细'] }), /失效/);
    console.log('另一会话仍可见，当前会话最后一个工作台隐藏后立即答复，后续请求使用新模型、推理强度和速度');

    await b.send(presence(false));
    await a.send(presence(true, 2));
    const auth = { type: 'settings', threadId: second, turnId: states[1].turnId } as const;
    await b.send({ ...auth, access: 'auto' });
    assert.equal(states[1].live?.access, 'auto', states[1].settingsNote);
    await b.send({ ...auth, access: 'ask' });
    assert.equal(states[1].live?.access, 'ask');
    f.release(true);
    const pending = await until(() => states[1].approvals[0], '第二会话的真实命令审批');
    const marker = join(f.cwd, 'approved.txt');
    assert.equal(existsSync(marker), false);
    assert.equal(pending.defaultLabel, '允许本次');
    await assert.rejects(a.send({ type: 'stop' }), /所有任务/);
    await until(() => !states[1].turnId, '超时后自动处理');
    assert.ok(Date.now() >= pending.deadline! - 30);
    assert.equal(readFileSync(marker, 'utf8'), 'remote-codex-approved');
    assert.match(states[1].autoResult ?? '', /等待超时/);
    assert.ok(states[0].tasks.every(t => t.entries.every(e => !e.text.includes('第二条会话'))));
    console.log('第二轮运行中切换审批人，可见窗口下按设定的两秒超时允许本次，原会话无串话');

    const recorded = await b.send({ type: 'turnHistory', threadId: second, cursor: null });
    assert.ok(recorded?.type === 'turnHistory');
    const saved = recorded.tasks.at(-1)!;
    const last = saved.entries.at(-1)!;
    assert.equal(last.kind, 'assistant');
    const prior = await b.send({ type: 'entryHistory', threadId: second, turnId: saved.id, before: last.id, cursor: null });
    assert.ok(prior?.type === 'entryHistory');
    assert.deepEqual(prior.entries.map(e => e.id), saved.entries.slice(0, -1).map(e => e.id));
    assert.ok(prior.entries.some(e => e.kind === 'command' && e.status === 'completed'));
    await assert.rejects(a.send({ type: 'turnHistory', threadId: second, cursor: null }), /会话已切换/);
    console.log('真实 CLI 按条目加载更早的命令，排除锚点且不能读取另一窗口的会话');

    await a.send({ type: 'send', threadId, text: '第一条会话的下一轮' });
    await until(() => !states[0].turnId, '下一轮结束');
    assert.equal(states[0].access, 'ask');
    assert.deepEqual(f.lastModel, { model: model.id, effort: 'max', tier: 'priority' });
    await a.send(presence(true, 1));
    await b.send({ type: 'switch', threadId });
    await b.send(presence(true, 1));
    f.setNext('wait');
    await a.send({ type: 'send', threadId, text: '等我填写报告格式' });
    await f.waitRequest();
    f.ask();
    const manual = await until(() => states[0].approvals[0], '收到手写问题');
    await b.send({ type: 'questionInput', token: manual.token });
    await until(() => states.every(s => s.approvals[0]?.editing && !s.approvals[0].deadline), '全部窗口取消本题超时');
    await b.send({ type: 'switch', threadId: second });
    await delay(1150);
    assert.equal(states[0].approvals[0]?.token, manual.token);
    await a.send({ type: 'answer', token: manual.token, answers: ['详细'] });
    await until(() => !states[0].turnId, '另一端手动回答');
    assert.equal(states[0].autoResult, undefined);
    await b.send({ type: 'switch', threadId });
    console.log('一端输入后所有窗口取消倒计时，剩余窗口可在原截止时间后手动回答');
    const beforeFirst = f.count;
    f.setNext('wait');
    await a.send({ type: 'send', threadId, text: '选择输出格式' });
    await f.waitRequest();
    f.ask();
    const first = await until(() => states[0].approvals[0], '等待首项倒计时');
    await until(() => !states[0].turnId && !states[1].turnId, '自动提交第一项');
    assert.ok(Date.now() >= first.deadline! - 30);
    assert.match(states[0].autoResult ?? '', /等待超时.*已提交第 1 项.*简短/);
    assert.equal(f.count, beforeFirst + 2, '首项模式不能创建额外的模型选择请求');
    console.log('工具提问超时提交首项，原任务继续，没有额外的模型选择请求');

    // 显式启用模型选择，验证仍可选择第二项。
    await a.send({ ...presence(true, 1), autoSelectMode: 'model' });
    const beforeAsk = f.count;
    f.setNext('wait');
    await a.send({ type: 'send', threadId, text: '请询问报告的格式' });
    await f.waitRequest();
    f.setNext('wait');
    f.ask();
    const q = await until(() => states[0].approvals[0], '选择题倒计时');
    await f.waitRequest();
    assert.ok(Date.now() >= q.deadline! - 30);
    assert.equal(f.lastModel.model, model.id);
    await until(() => states[0].approvals[0]?.choosing, '进入自动选择');
    f.release(false, undefined, '{"choices":[2]}');
    await until(() => !states[0].turnId && !states[1].turnId, '选中第二项并继续任务');
    assert.match(states[0].autoResult ?? '', /ChatGPT 已选.*详细/);
    assert.equal(f.count, beforeAsk + 3);
    assert.equal(states[0].tasks.some(t => t.entries.some(e => e.text.includes('"choices"'))), false);
    console.log('真实提问超时后使用同一模型选择第二项，自动继续任务，临时推理未进入会话');

    await a.send(presence(true, 1));
    f.setNext('wait');
    await a.send({ type: 'send', threadId, text: '账号操作有哪些步骤' });
    await f.waitRequest();
    const count = f.count;
    f.release(false, undefined, '需要你在账号页面操作。\n\n1. 请点 [创建 GitHub 空仓库](https://github.com/new)，保留私有设置。\n'
      + '2. 请登录 [Marketplace 管理页](https://marketplace.visualstudio.com/manage)，选择发布者。\n\n哪一步完成了都可以告诉我。');
    const card = await until(() => states[0].replyCard?.suggested && states[0].replyCard, '普通消息超时自动选择');
    assert.deepEqual(card.suggested, ['创建 GitHub 空仓库']);
    await until(() => states[1].replyCard?.suggested?.[0] === card.suggested![0], '两端均选第一项');
    assert.equal(states[0].turnId, null);
    await delay(250);
    assert.equal(f.count, count, '等待确认期间不能自动开始下一轮');
    const reply = { type: 'reply', token: card.token, answers: ['先做本地测试'] } as const;
    const attempts = await Promise.allSettled([a, b].map(c => c.send({ ...reply, answers: [...reply.answers] })));
    assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
    await until(() => !states[0].turnId && !states[0].replyCard, '普通回复已确认');
    assert.equal(f.count, count + 1);
    assert.equal(states[0].tasks.at(-1)?.entries[0].text, '先做本地测试');
    console.log('普通回复超时选中第一项并等待确认，两个窗口同时确认只提交一次，手写内容优先');
    // 在真正的工作目录里查找并选入文件，验证沙箱、计划模式、图像和持续目标都由 CLI 接收。
    writeFileSync(join(f.cwd, '菜单检查.txt'), '测试文件');
    writeFileSync(join(f.cwd, '示例.png'), readFileSync(join(__dirname, 'fixtures/示例.png')));
    const result = await a.send({ type: 'files', directory: '', search: '菜单检查' });
    assert.ok(result?.type === 'files' && result.items.some(x => x.path === '菜单检查.txt'));
    await a.send({ type: 'switch', threadId: null });
    f.setNext('wait');
    await a.send({ type: 'send', threadId: null, plan: true, text: '只做计划',
      attachments: [{ type: 'file', path: '菜单检查.txt' }, { type: 'file', path: '示例.png' }] });
    await f.waitRequest();
    assert.deepEqual(f.lastInput, { plan: true, image: true, projectFile: true });
    const planThread = states[0].threadId!;
    assert.equal(states[0].plan, true);
    await a.send({ type: 'settings', threadId: planThread, turnId: states[0].turnId, plan: false });
    assert.equal(states[0].plan, false);
    assert.equal(states[0].live?.plan, true);
    const afterEntryId = states[0].tasks.at(-1)!.entries.at(-1)!.id;
    await a.send({ type: 'steer', threadId: planThread, turnId: states[0].turnId!, text: '补充附件',
      afterEntryId, attachments: [{ type: 'file', path: '菜单检查.txt' }] });
    // Codex 收到追加后会结束当前 HTTP 流，随即把附件放进新的模型请求。
    await until(() => states[0].tasks.some(t => t.entries.some(e => e.text.includes('补充附件') && !e.status)), '补充进入真实轮次');
    await until(() => !states[0].turnId, '带附件的计划轮次结束');
    assert.equal(JSON.stringify(states[0]).includes('data:image'), false);
    console.log('真实 CLI 完成文件模糊搜索、图片输入、内置计划模式、运行中关闭计划与带附件追加');
    const imageBytes = readFileSync(join(f.cwd, '示例.png')).toString('base64');
    const submitted = states[0].tasks.at(-1)!;
    const position = submitted.entries.findIndex(e => e.id === afterEntryId);
    assert.ok(position >= 0 && submitted.entries[position + 1]?.text.includes('补充附件'));
    const uploaded = submitted.entries.find(e => e.kind === 'user' && e.pictures?.length);
    assert.ok(uploaded, '用户发给 Codex 的图片在会话中可见');
    const attachment = await a.send({ type: 'entryImage', threadId: planThread, turnId: submitted.id, entryId: uploaded.id, index: 0 });
    assert.ok(attachment?.type === 'image' && attachment.base64 === imageBytes);

    const path = join(f.dir, '工具图片 #%.png');
    writeFileSync(path, Buffer.from(imageBytes, 'base64'));
    f.setNext('wait');
    await a.send({ type: 'send', threadId: planThread, text: '查看临时目录中的图片' });
    await f.waitRequest();
    f.setNext('wait');
    f.viewImage(path);
    await f.waitRequest();
    const viewed = await until(() => states[0].tasks.at(-1)?.entries.find(e => e.text === '查看图片' && e.pictures?.length),
      '模型仍在执行时收到图片记录');
    const ref = { threadId: planThread, turnId: states[0].tasks.at(-1)!.id, entryId: viewed.id, index: 0 };
    await assert.rejects(a.send({ type: 'image', source: encodeURIComponent(path) }), /当前工程/);
    const image = await a.send(itemPictureQuery(states[0], undefined, ref));
    assert.ok(image?.type === 'image' && image.base64 === imageBytes);
    f.release();
    await until(() => !states[0].turnId, '查看图片的任务完成');
    const history = await a.send({ type: 'preview', threadId: planThread });
    assert.ok(history?.type === 'preview' && history.tasks.flatMap(t => t.entries).some(e =>
      e.text === '查看图片' && e.pictures?.[0].name === '工具图片 #%.png'));
    assert.equal(JSON.stringify(history).includes('data:image'), false);
    rmSync(path);
    const savedPicture = await a.send(itemPictureQuery(states[0], history, { ...ref, preview: true }));
    assert.deepEqual(savedPicture, image);
    console.log('真实 Codex 的工程外工具图片实时可见，原文件删除后历史预览仍能从会话还原');
    await a.send({ type: 'switch', threadId: null });
    f.setNext('wait');
    const beforeGoal = f.count;
    await a.send({ type: 'goal', threadId: null, objective: '完成隔离目标验证', access: 'full' });
    await f.waitRequest();
    const goalThread = states[0].threadId;
    assert.ok(goalThread);
    assert.equal(states[0].goal?.objective, '完成隔离目标验证');
    assert.equal(states[1].goal, undefined);
    assert.equal(f.count, beforeGoal + 1);
    await a.send({ type: 'goal', threadId: goalThread, objective: null });
    assert.equal(states[0].goal, undefined);
    f.release();
    await until(() => !states[0].turnId, '清除目标后自动轮次结束');
    console.log('真实目标启动一次，清除后未追加任务，其他会话不受影响');

    const other = users[2] = await Client.connect(otherPaths, s => { states[2] = s; }, () => {}, start);
    await until(() => states[2]?.ready, '其他工作区常驻服务就绪');
    f.setNext('wait');
    await other.send({ type: 'send', threadId: null, text: '检查全部工作区的执行状态', access: 'full' });
    await f.waitRequest();
    const otherThread = states[2].threadId;
    assert.ok(otherThread && states[2].running?.some(row => row.id === otherThread));
    const findOther = async () => {
      const list = await a.send({ type: 'browse', all: true, cursor: null });
      assert.ok(list?.type === 'page');
      const row = list.rows.find(row => row.id === otherThread);
      assert.equal(row?.project, workspace.id);
      return row;
    };
    const initial = await findOther();
    assert.deepEqual(initial?.activity, {});
    assert.ok(!states[0].running?.some(row => row.id === otherThread));
    const beforeRename = f.count;
    const originalTurn = states[2].turnId;
    const rename = { type: 'rename', threadId: otherThread, name: '跨工作区的新标题' } as const;
    await a.send(rename);
    await until(() => states[2].threadTitle === rename.name, '所属工作区同步标题');
    const renamed = await findOther();
    assert.equal(renamed?.title, rename.name);
    assert.equal(renamed?.updated, initial?.updated);
    assert.deepEqual(renamed?.activity, {});
    assert.equal(states[2].turnId, originalTurn);
    assert.equal(states[0].threadId, goalThread);
    assert.equal(f.count, beforeRename);
    f.release();
    await until(() => !states[2].turnId, '其他工作区任务完成');
    assert.equal((await findOther())?.activity, undefined);
    await other.send({ type: 'stop' });
    await until(() => !existsSync(otherPaths.socket), '其他工作区服务已退出');
    await a.send({ ...rename, name: '离线工程标题' });
    assert.equal((await findOther())?.title, '离线工程标题');
    assert.equal((await findOther())?.activity, undefined);
    assert.ok(!existsSync(otherPaths.socket));
    console.log('全部工作区显示其他后台的执行状态，任务结束后清除，已停止的后台不会被启动');
    const reconnected = users[3] = await Client.connect(otherPaths, s => { states[3] = s; }, () => {}, start);
    await until(() => states[3]?.ready, '原工程重新打开');
    assert.equal(states[3].threadId, otherThread);
    assert.equal(states[3].threadTitle, '离线工程标题');
    assert.equal(states[3].historySnapshot, true);
    assert.equal(f.count, beforeRename);
    await reconnected.send({ type: 'stop' });
    await until(() => !existsSync(otherPaths.socket), '重新打开的工作区已退出');
    console.log('跨窗口、跨工作区直接修改聊天标题，不影响运行或排序，重新启动后从 Codex 恢复');

    await a.send({ type: 'stop' });
    await until(() => !existsSync(paths.socket), '释放服务');
  } finally {
    for (const c of users) c.dispose();
    for (const [service, state] of [[paths, states[0]], [otherPaths, states[3] ?? states[2]]] as const) {
      if (state && existsSync(service.socket)) {
        try { process.kill(state.pid, 'SIGTERM'); } catch { /* 已退出 */ }
        await delay(500);
      }
      if (!existsSync(service.socket)) rmSync(service.dir, { recursive: true, force: true });
    }
    f.close();
    if (!existsSync(paths.socket) && !existsSync(otherPaths.socket)) {
      rmSync(otherPaths.workspaceIndexes, { recursive: true, force: true });
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
