import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/*
 * 告警推送。
 *
 * 发送一律打到本机起的假服务上，不碰真的 Telegram。盯的是三件事：
 * 凭据不会从任何出口漏出去、发不出去的不会丢、对方拒收时不会假装成功。
 */

const TOKEN = '123456789:AAEhBOweik6ad9r_QXMENQjcrGbqCr4K-bc';
const DAY = 86_400_000;

let dir: string;
let db: import('node:sqlite').DatabaseSync;
let notify: typeof import('./notify.js');
let server: Server;
let base: string;

interface Seen {
  url: string;
  headers: IncomingMessage['headers'];
  body: any;
}
let seen: Seen[] = [];
let answer: (req: IncomingMessage, res: ServerResponse) => void;

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  (_: IncomingMessage, res: ServerResponse) => {
    res.writeHead(status, headers);
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

const note = (message: string, extra = {}) => ({
  kind: 'offline',
  level: 'error' as const,
  status: 'firing' as const,
  nodeId: 'n1',
  nodeName: 'n1',
  message,
  ts: Date.now(),
  ...extra,
});

const telegram = (extra = {}) =>
  notify.createChannel({ kind: 'telegram', token: TOKEN, chatId: '-100123', apiBase: base, ...extra });
const webhook = (extra = {}) => notify.createChannel({ kind: 'webhook', url: `${base}/hook/s3cr3t-abcd1234`, ...extra });
const queued = () => (db.prepare('SELECT COUNT(*) AS n FROM notify_outbox').get() as { n: number }).n;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sonar-notify-'));
  process.env.SONAR_DB = join(dir, 'test.db');
  db = (await import('./db.js')).db;
  notify = await import('./notify.js');
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : null });
      answer(req, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  seen = [];
  answer = reply(200, { ok: true });
  db.exec('DELETE FROM notify_channels; DELETE FROM notify_outbox;');
});

// —— 凭据

test('返回给前端的内容里找不到任何一个完整凭据', () => {
  telegram();
  webhook({ authorization: 'Bearer top-secret-value' });
  const dump = JSON.stringify(notify.listChannels());
  for (const s of [TOKEN, TOKEN.split(':')[1]!, 's3cr3t', 'top-secret-value']) {
    assert.ok(!dump.includes(s), `漏出了 ${s}`);
  }
  const [tg, wh] = notify.listChannels();
  assert.equal(tg!.telegram!.tokenHint, '…K-bc');
  assert.equal(wh!.webhook!.urlHint, `${base}/…1234`);
  assert.equal(wh!.webhook!.hasAuthorization, true);
});

test('报错里不带凭据，哪怕对方把请求地址原样回显', async () => {
  const c = telegram();
  answer = (req, res) => reply(404, { ok: false, description: `no route for ${req.url}` })(req, res);
  await notify.testChannel(c.id);
  const view = notify.getChannel(c.id)!;
  assert.match(view.lastError, /no route for/);
  assert.ok(!view.lastError.includes(TOKEN));
  assert.ok(!view.lastError.includes(TOKEN.split(':')[1]!));
});

test('换了目的地就要重填凭据，不能借测试把旧凭据骗到别处去', () => {
  const tg = telegram();
  assert.throws(() => notify.updateChannel(tg.id, { apiBase: 'https://evil.example' }), /重新填一次 Bot Token/);
  const wh = webhook({ authorization: 'Bearer x' });
  assert.throws(() => notify.updateChannel(wh.id, { url: 'https://evil.example/' }), /重新填一次 Authorization/);
  // 明确清掉，或者重填，都可以
  notify.updateChannel(wh.id, { url: 'https://ok.example/', authorization: null });
  notify.updateChannel(tg.id, { apiBase: 'https://ok.example', token: TOKEN });
});

test('编辑时凭据留空就是保持原值', async () => {
  const c = telegram();
  notify.updateChannel(c.id, { name: '值班群', chatId: '-100999', token: '' });
  assert.equal((await notify.testChannel(c.id)).ok, true);
  assert.equal(seen[0]!.url, `/bot${TOKEN}/sendMessage`);
  assert.equal(seen[0]!.body.chat_id, '-100999');
  assert.equal(notify.getChannel(c.id)!.name, '值班群');
});

test('库文件只有属主能读', () => {
  assert.equal(statSync(join(dir, 'test.db')).mode & 0o777, 0o600);
});

test('填错的配置在保存时就拦下', () => {
  const bad: Array<[object, RegExp]> = [
    [{ kind: 'email' }, /不支持/],
    [{ kind: 'telegram', token: 'abc', chatId: '1' }, /Token 的格式/],
    [{ kind: 'telegram', token: TOKEN, chatId: '我的群' }, /Chat ID/],
    [{ kind: 'webhook', url: 'ftp://x/y' }, /http 和 https/],
    [{ kind: 'webhook', url: 'https://u:p@x/y' }, /用户名和密码/],
    [{ kind: 'webhook', url: 'https://x/y', authorization: 'a\r\nX-Evil: 1' }, /Authorization/],
    [{ kind: 'webhook', url: 'https://x/y', template: '{oops' }, /JSON/],
    [{ kind: 'webhook', url: 'https://x/y', template: '{"a":"b"}' }, /\{\{text\}\}/],
  ];
  for (const [input, why] of bad) assert.throws(() => notify.createChannel(input as never), why);
  assert.equal(notify.listChannels().length, 0);
});

// —— 发送

test('Telegram：发到指定的群和话题，多条合成一条', async () => {
  telegram({ threadId: '7' });
  notify.enqueueNotes([note('a 已离线'), note('b 恢复在线', { status: 'resolved', level: 'info' })]);
  notify.enqueueNotes([note('c 磁盘已用 91%', { level: 'warn' })]);
  await notify.flushOutbox();
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.body.message_thread_id, 7);
  assert.match(seen[0]!.body.text, /^【Sonar】2 条告警，1 条恢复\n🔴 a 已离线.*\n🟢 b 恢复在线.*\n🟡 c 磁盘/);
  assert.equal(queued(), 0);
});

test('Webhook：默认格式带结构化内容，自定义格式里的引号和换行不会撑坏 JSON', async () => {
  webhook({ authorization: 'Bearer x' });
  webhook({ template: '{"msgtype":"text","text":{"content":"{{text}}"},"n":1}' });
  notify.enqueueNotes([note('机器 "x"\n\\ 离线')]);
  await notify.flushOutbox();
  const plain = seen.find((s) => s.body.alerts)!;
  assert.equal(plain.headers.authorization, 'Bearer x');
  assert.equal(plain.body.alerts[0].message, '机器 "x"\n\\ 离线');
  const custom = seen.find((s) => s.body.msgtype)!;
  assert.match(custom.body.text.content, /机器 "x"\n\\ 离线/);
  assert.equal(custom.body.n, 1);
});

test('文字太长时截断并说明还有多少条，不超过企业微信的 2048 字节', () => {
  const { text } = notify.composeMessage(Array.from({ length: 60 }, (_, i) => note(`第 ${i} 台机器已离线很久很久`)));
  assert.ok(Buffer.byteLength(text) <= 2048, `${Buffer.byteLength(text)} 字节`);
  assert.match(text, /还有 \d+ 条，请打开面板查看$/);
});

test('HTTP 200 但 body 里写着拒收：算失败，不重发', async () => {
  const c = webhook();
  answer = reply(200, { errcode: 310000, errmsg: 'keywords not in content' });
  const r = await notify.testChannel(c.id);
  assert.deepEqual(r.ok, false);
  assert.match(notify.getChannel(c.id)!.lastError, /310000.*keywords not in content/);

  notify.enqueueNotes([note('x')]);
  assert.equal(await notify.flushOutbox(), 1, '要让人知道有一条没送到');
  assert.equal(queued(), 0);

  // PushPlus 的成功码是 200，不能当成拒收
  answer = reply(200, { code: 200, msg: '请求成功' });
  assert.equal((await notify.testChannel(c.id)).ok, true);
});

test('不跟随跳转', async () => {
  const c = webhook();
  answer = reply(302, '', { location: `${base}/elsewhere` });
  const r = await notify.testChannel(c.id);
  assert.equal(r.ok, false);
  assert.equal(seen.length, 1);
});

// —— 重试

test('发不出去就留着，按退避重试；恢复后积压的合成一条补发', async () => {
  const c = webhook();
  const t0 = Date.now();
  answer = reply(502, 'bad gateway');
  notify.enqueueNotes([note('first')]);
  assert.equal(await notify.flushOutbox({ now: t0 }), 0, '头一次失败不惊动人');
  assert.equal(queued(), 1);
  await notify.flushOutbox({ now: t0 + 10_000 });
  assert.equal(seen.length, 1, '还没到重试时间');
  await notify.flushOutbox({ now: t0 + 31_000 });
  assert.equal(seen.length, 2);
  assert.equal(await notify.flushOutbox({ now: t0 + 31_000 + 121_000 }), 1, '连续三次失败该说一声了');

  notify.enqueueNotes([note('second')]);
  answer = reply(200, {});
  await notify.flushOutbox({ now: t0 + DAY / 2 });
  assert.equal(seen.length, 4);
  assert.deepEqual(seen[3]!.body.alerts.map((a: any) => a.message), ['first', 'second']);
  assert.equal(queued(), 0);
  const view = notify.getChannel(c.id)!;
  assert.equal(view.lastError, '');
  assert.ok(view.lastOkAt > 0);
});

test('Telegram 限流：按它要求的时间等，不提前再撞', async () => {
  telegram();
  const t0 = Date.now();
  answer = reply(429, { ok: false, description: 'Too Many Requests', parameters: { retry_after: 300 } });
  notify.enqueueNotes([note('x')]);
  await notify.flushOutbox({ now: t0 });
  await notify.flushOutbox({ now: t0 + 200_000 });
  assert.equal(seen.length, 1);
  answer = reply(200, { ok: true });
  await notify.flushOutbox({ now: t0 + 301_000 });
  assert.equal(seen.length, 2);
  assert.equal(queued(), 0);
});

test('改完配置立刻重试，不用等退避', async () => {
  const c = webhook();
  const t0 = Date.now();
  answer = reply(500, '');
  notify.enqueueNotes([note('x')]);
  await notify.flushOutbox({ now: t0 });
  answer = reply(200, '');
  notify.updateChannel(c.id, { url: `${base}/fixed` });
  await notify.flushOutbox({ now: t0 + 1000 });
  assert.equal(seen[1]!.url, '/fixed');
  assert.equal(queued(), 0);
});

test('压了一天以上的不再发，但要让人知道', async () => {
  webhook();
  notify.enqueueNotes([note('x')]);
  assert.equal(await notify.flushOutbox({ now: Date.now() + DAY + 1000 }), 1);
  assert.equal(seen.length, 0);
  assert.equal(queued(), 0);
});

test('一个渠道卡住不影响另一个；超时有明确说法', async () => {
  const stuck = webhook();
  telegram();
  answer = (req, res) => {
    if (req.url!.startsWith('/bot')) reply(200, { ok: true })(req, res);
    // 另一边一直不回
  };
  notify.enqueueNotes([note('x')]);
  await notify.flushOutbox({ timeoutMs: 200 });
  assert.equal(queued(), 1);
  assert.match(notify.getChannel(stuck.id)!.lastError, /没有响应/);
});

test('连不上时给的是人话，不是 fetch failed', async () => {
  // 借一个刚关掉的端口，保证没人在听
  const gone = createServer();
  await new Promise<void>((r) => gone.listen(0, '127.0.0.1', r));
  const { port } = gone.address() as AddressInfo;
  await new Promise((r) => gone.close(r));

  const refused = notify.createChannel({ kind: 'webhook', url: `http://127.0.0.1:${port}/x` });
  assert.deepEqual(await notify.testChannel(refused.id), { ok: false, error: '连接被拒绝' });
  const banned = notify.createChannel({ kind: 'webhook', url: 'http://127.0.0.1:6667/x' });
  assert.match(((await notify.testChannel(banned.id)) as { error: string }).error, /端口不允许/);
});

test('停用的渠道不入队，停用时清掉积压', () => {
  const c = webhook();
  notify.enqueueNotes([note('x')]);
  assert.equal(queued(), 1);
  notify.updateChannel(c.id, { enabled: false });
  assert.equal(queued(), 0);
  notify.enqueueNotes([note('y')]);
  assert.equal(queued(), 0);
});
