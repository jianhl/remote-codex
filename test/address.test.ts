import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { parseAddress } from '../src/addresses';
import { createMarkdown } from '../src/markdown';
import { addressSource } from '../src/pictureSource';
import { PortForwards } from '../src/portForward';
import type { State } from '../src/protocol';
import type { Target } from '../src/target';

const md = createMarkdown();
const example = 'http://192.168.10.180:18853/';
const target: Target = { kind: 'native', settings: {}, local: '/demo', folder: '/demo' };

// WSL 的回环代理在关闭后可能短暂接受连接再重置。直接验证原监听地址可以重新绑定。
async function assertReleased(port: number) {
  const server = createServer();
  server.listen(port, '127.0.0.1');
  try { await once(server, 'listening'); }
  finally { server.close(); }
}

test('部署地址、端口、Markdown 链接、行内地址与图片引用分别编号', () => {
  const reply = '一、部署版本\n- 管理界面：' + example + '。还有 192.168.10.180:18853，' +
    '[管理**界面**](http://192.168.10.180:18853/status?a=1&b=2#page) 和 `localhost:3000`\n' +
    '[图](demo.png) <https://10.1.1.1/> [外部](https://example.org) [127.0.0.1:1234](https://example.org)\n' +
    '~~~\n127.0.0.1:8080\n~~~';
  const { addresses, pictures, html } = md(reply);
  assert.deepEqual(addresses, [example, example, example + 'status?a=1&b=2#page', 'http://localhost:3000/', 'https://10.1.1.1/']);
  assert.deepEqual(pictures, [{ source: 'demo.png', alt: '图' }]);
  assert.equal(html.match(/class="address-link"/g)?.length, 5);
  assert.match(html, /管理<strong>界面<\/strong><\/button>/);
  assert.match(html, /href="https:\/\/example.org"/);
  assert.doesNotMatch(html, /href="http:\/\/192/);
  assert.deepEqual(md('（10.0.1.2:5000/a(b)） http://127.0.0.1:80/路径。').addresses,
    ['http://10.0.1.2:5000/a(b)', 'http://127.0.0.1/%E8%B7%AF%E5%BE%84']);
  const plain = md('<img src=x> ' + example, true);
  assert.doesNotMatch(plain.html, /<img/);
  assert.equal(plain.addresses[0], example);
});

test('明确的 IP 链接和 localhost 支持转发，拒绝伪装、凭证、越界端口和其他协议', () => {
  for (const address of ['127.0.0.1:81', 'http://10.0.0.1', 'https://172.31.255.255:65535/',
    '0.0.0.0:5173', 'localhost:3000', 'http://[::1]:8080/', '[fd12::1]:8443',
    'http://172.32.0.1', 'http://8.8.8.8:90/', 'https://[2001:db8::1]:8443/']) assert.ok(parseAddress(address), address);
  for (const address of ['192.168.0.1', 'http://192.168.1.2.attacker.invalid:3000', 'http://example.com',
    'http://127.0.0.1@evil.invalid:80', 'https://user:pass@192.168.1.1:9',
    'http://127.0.0.1:0', '127.0.0.1:65536', 'http://127.1', 'file:///127.0.0.1:123',
    'javascript:127.0.0.1:75', 'https://192.168.0.11:88\\@x', 'http://012.0.0.1:99']) {
    assert.equal(parseAddress(address), undefined, address);
    assert.deepEqual(md(address).addresses, [], address);
  }
});

test('按链接目标识别 IP，保留非默认端口、查询参数与锚点', () => {
  const result = md('[192.168.10.180:18853](https://example.com) [外部服务](https://203.0.113.1:8443/?q=1#ok) ' +
    'http://[2001:DB8::2]:8080/ 和 `192.168.10.180:18853`');
  assert.deepEqual(result.addresses, ['https://203.0.113.1:8443/?q=1#ok', 'http://[2001:db8::2]:8080/', example]);
});

test('宿主只接受原消息里的地址，拒绝伪造、旧记录和过期预览', () => {
  const state = { threadId: 'one', cwd: '/demo', tasks: [{ id: 'turn', entries: [
    { id: 'reply', kind: 'assistant', text: '[访问](' + example + ')' },
    { id: 'mine', kind: 'user', text: example }, { id: 'tool', kind: 'tool', text: example },
  ] }] } as State;
  const ref = { threadId: 'one', turnId: 'turn', entryId: 'reply', index: 0, address: example };
  assert.equal(addressSource(state, undefined, ref).href, example);
  assert.equal(addressSource(state, undefined, { ...ref, entryId: 'mine' }).href, example);
  assert.equal(addressSource(state, { ...state, threadId: 'two' }, { ...ref, threadId: 'two', preview: true }).href, example);
  for (const patch of [{ index: 1 }, { address: 'http://localhost:3333/' }, { threadId: 'two' }, { preview: true }, { entryId: 'tool' }])
    assert.throws(() => addressSource(state, undefined, { ...ref, ...patch }));
});

test('并发打开同一服务只建一个回环监听，保留路径和参数，删除会关闭现有连接', async t => {
  const origin = createServer((req, res) => res.end(req.url));
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  t.after(() => { origin.closeAllConnections(); origin.close(); });
  const endpoint = origin.address();
  assert.ok(endpoint && typeof endpoint !== 'string');
  const original = new URL('http://127.0.0.1:' + endpoint.port + '/a%2Fb?q=a%26b#top');
  const second = new URL('/two', original);
  const ports = new PortForwards();
  t.after(() => ports.dispose());
  assert.equal(ports.local(target, original), undefined);
  const [first, next] = await Promise.all([ports.forward(target, original), ports.forward(target, second)]);
  const local = new URL(first);
  assert.equal(local.hostname, '127.0.0.1');
  assert.notEqual(local.port, original.port);
  assert.equal(local.host, new URL(next).host);
  assert.equal(local.host, ports.local(target, second));
  assert.equal(ports.local({ ...target, kind: 'ssh', host: 'other' }, second), undefined);
  assert.equal(local.hash, '#top');
  assert.equal(await (await fetch(first)).text(), '/a%2Fb?q=a%26b');
  const client = connect(+local.port, '127.0.0.1');
  await once(client, 'connect');
  client.write('GET /check HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
  const [data] = await once(client, 'data');
  assert.match(data.toString(), /HTTP\/1.1 200/);
  const closed = once(client, 'close');
  await ports.remove(target, second);
  await closed;
  assert.equal(ports.local(target, original), undefined);
  await assertReleased(+local.port);
});

test('VS Code 返回不同本地端口时正确复用转接，删除只关闭绑定端口，失败可重建', async t => {
  const resolved: number[] = [], closed: number[] = [];
  const ports = new PortForwards({
    async resolve(port) {
      resolved.push(port);
      if (resolved.length === 1) throw new Error('连接中断');
      return '127.0.0.1:45678';
    },
    async close(port) { closed.push(port); },
  });
  t.after(() => ports.dispose());
  const url = new URL('https://192.168.10.180:18853/path?v=2#part');
  await assert.rejects(ports.forward(target, url), /连接中断/);
  assert.equal(ports.local(target, url), undefined);
  assert.equal(await ports.forward(target, url), 'https://127.0.0.1:45678/path?v=2#part');
  await ports.forward(target, url);
  assert.equal(resolved[1], resolved[2]);
  await ports.remove(target, url);
  await ports.remove(target, url);
  assert.deepEqual(closed, [resolved[1]]);
});

test('窗口关闭时清理端口，迟到的转发结果不能再次打开浏览器', async () => {
  let finish!: (address: string) => void;
  let notify!: (port: number) => void;
  const pending = new Promise<string>(resolve => { finish = resolve; });
  const listening = new Promise<number>(resolve => { notify = resolve; });
  const closed: number[] = [];
  const ports = new PortForwards({
    resolve(port) { notify(port); return pending; },
    async close(port) { closed.push(port); },
  });
  const url = new URL(example);
  const opening = ports.forward(target, url);
  const port = await listening;
  ports.dispose();
  finish('127.0.0.1:45678');
  await assert.rejects(opening, /已关闭/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closed, [port]);
  assert.equal(ports.local(target, url), undefined);
  await assertReleased(port);
});
