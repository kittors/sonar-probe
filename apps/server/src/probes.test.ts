import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/*
 * 主动探测。
 *
 * 重点锁三件事：任务和结果不能串到别的机器上；补报的结果要进到它该在的那个桶里；
 * "没测成"不能被算成"丢包"。
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** 对齐到整点，桶边界才好算 */
const NOW = Math.floor(Date.UTC(2026, 11, 20, 12) / HOUR) * HOUR;

let dir: string;
let db: import('node:sqlite').DatabaseSync;
let probes: typeof import('./probes.js');
let site: typeof import('./site-check.js');

const KEEP = { rawHours: 26, fineDays: 35, coarseDays: 730 };

function node(id: string, agentVersion = '0.4.0') {
  db.prepare(
    `INSERT INTO nodes (id, name, hostname, ip, cpu_cores, mem_total, disk_total, agent_version)
     VALUES (?, ?, ?, '192.0.2.1', 2, 1000, 1000, ?)`,
  ).run(id, id, id, agentVersion);
}

const tcp = (extra: object = {}) =>
  probes.createTarget({ name: '香港入口', kind: 'tcp', host: 'hk.example.com', port: 443, ...extra }, NOW);
const web = (url = 'https://example.com/', extra: object = {}) =>
  probes.createTarget({ name: '官网', kind: 'http', url, ...extra }, NOW);

/** 以一台装好密钥的新采集端的身份上报 */
const report = (nodeId: string, probeResults: unknown[] = [], now = NOW, probeRev = '') =>
  probes.handleAgentProbes(nodeId, { probeRev, probeResults }, true, now);

const round = (id: string, over: object = {}) => ({
  id, ageMs: 0, sent: 5, lost: 0, rttAvg: 40, rttMax: 60, error: '', ...over,
});

const count = (table: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sonar-probes-'));
  process.env.SONAR_DB = join(dir, 'test.db');
  process.env.SONAR_DATA_DIR = dir;
  ({ db } = await import('./db.js'));
  probes = await import('./probes.js');
  site = await import('./site-check.js');
});

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const t of ['nodes', 'probe_targets', 'probe_assignments', 'probe_results', 'probe_rollup', 'probe_sites']) {
    db.exec(`DELETE FROM ${t}`);
  }
  db.exec("DELETE FROM meta WHERE key LIKE 'probe_rollup%'");
  node('a');
  node('b');
});

// ————————————————————————————————————————————————————————
// 目标
// ————————————————————————————————————————————————————————

test('填错的目标当场说清楚错在哪', () => {
  const bad: Array<[object, RegExp]> = [
    [{ kind: 'ftp' }, /类型/],
    [{ name: '  ' }, /名称/],
    [{ host: '' }, /地址/],
    [{ host: 'https://hk.example.com' }, /不要带/],
    [{ host: 'hk.example.com:443' }, /端口单独填/],
    [{ host: 'a b; rm -rf /' }, /不要带|有效/],
    [{ host: '-oProxyCommand=x' }, /有效/],
    [{ port: 0 }, /端口/],
    [{ port: 70000 }, /端口/],
    [{ intervalSeconds: 1 }, /间隔/],
    [{ allNodes: false, nodeIds: [] }, /至少选一台/],
    [{ allNodes: false, nodeIds: ['没有这台'] }, /至少选一台/],
  ];
  for (const [patch, why] of bad) assert.throws(() => tcp(patch), why, JSON.stringify(patch));
  for (const url of ['example.com', 'ftp://example.com', 'https://u:p@example.com']) {
    assert.throws(() => web(url), probes.ProbeError, url);
  }
  assert.equal(count('probe_targets'), 0);
});

test('IPv6 带不带方括号都收，中文域名转成 ASCII', () => {
  assert.equal(tcp({ host: '[2001:db8::1]' }).host, '2001:db8::1');
  assert.equal(tcp({ host: '2001:db8::1' }).host, '2001:db8::1');
  assert.equal(tcp({ host: '例子.测试' }).host, 'xn--fsqu00a.xn--0zwm56d');
});

test('目标数有上限', () => {
  for (let i = 0; i < probes.MAX_TARGETS; i++) tcp({ name: `t${i}` });
  assert.throws(() => tcp(), (e: unknown) => e instanceof probes.ProbeError && e.status === 409);
});

test('类型不能改；改名不要求重选机器，哪怕选中的那台已经没了', () => {
  const t = tcp({ allNodes: false, nodeIds: ['a'] });
  assert.throws(() => probes.updateTarget(t.id, { kind: 'icmp' }), /类型不能改/);
  db.exec("DELETE FROM probe_assignments WHERE node_id='a'");
  assert.equal(probes.updateTarget(t.id, { name: '新名字' }).name, '新名字');
  assert.throws(() => probes.updateTarget('没有', {}), (e: unknown) => (e as { status: number }).status === 404);
});

test('删掉目标，结果、汇总、状态一起清干净', () => {
  const t = tcp();
  const w = web();
  report('a', [round(t.id, { ageMs: 30 * MIN })]);
  probes.recordSiteCheck(w.id, { ok: true, status: 200, ms: 10, error: '', certExpiresAt: 0 }, NOW - 30 * MIN);
  probes.maintainProbes(KEEP, NOW);
  assert.ok(count('probe_rollup') > 0);
  assert.equal(probes.deleteTarget(t.id), true);
  assert.equal(probes.deleteTarget(w.id), true);
  assert.equal(probes.deleteTarget(w.id), false);
  for (const table of ['probe_targets', 'probe_assignments', 'probe_results', 'probe_rollup', 'probe_sites']) {
    assert.equal(count(table), 0, table);
  }
});

// ————————————————————————————————————————————————————————
// 下发
// ————————————————————————————————————————————————————————

test('只下发归这台机器测的；全部机器的目标，后来接入的也算', () => {
  const all = tcp({ name: '全部' });
  const onlyA = tcp({ name: '只有 a', allNodes: false, nodeIds: ['a'] });
  tcp({ name: '停用的', enabled: false });
  web();
  const ids = (n: string) => probes.planFor(n).tasks.map((t) => t.id).sort();
  assert.deepEqual(ids('a'), [all.id, onlyA.id].sort());
  assert.deepEqual(ids('b'), [all.id]);
  node('c');
  assert.deepEqual(ids('c'), [all.id]);
});

test('任务没变就不重复下发，变了、清空了都会再发一次', () => {
  const t = tcp();
  const first = report('a')!;
  assert.equal(first.tasks.length, 1);
  assert.equal(report('a', [], NOW, first.rev), null);

  probes.updateTarget(t.id, { name: '只改名字' });
  assert.equal(report('a', [], NOW, first.rev), null, '名字和采集端无关');

  probes.updateTarget(t.id, { port: 8443 });
  const second = report('a', [], NOW, first.rev)!;
  assert.equal(second.tasks[0]!.port, 8443);

  probes.deleteTarget(t.id);
  // 空任务也要发下去，否则采集端会一直测一个已经删掉的目标
  assert.deepEqual(report('a', [], NOW, second.rev)!.tasks, []);
});

test('没有独立密钥的机器既拿不到任务，也交不了结果', () => {
  const t = tcp();
  assert.equal(
    probes.handleAgentProbes('a', { probeRev: '', probeResults: [round(t.id)] }, false, NOW),
    null,
  );
  assert.equal(count('probe_results'), 0);
  assert.equal(probes.agentProbeState({ id: 'a', agentVersion: '0.4.0' }), 'no_secret');
});

test('界面上分得清：太旧、关掉了、能测', () => {
  const state = (agentVersion: string) => probes.agentProbeState({ id: 'a', agentVersion });
  assert.equal(probes.handleAgentProbes('a', {}, true, NOW), null);
  assert.equal(state('0.3.0'), 'too_old');
  assert.equal(state(''), 'too_old');
  assert.equal(state('1.0.0'), 'ready');
  tcp();
  assert.equal(report('a', [], NOW, 'off'), null, '关掉了就不再塞任务');
  assert.equal(state('0.4.0'), 'off');
  report('a');
  assert.equal(state('0.4.0'), 'ready');
});

// ————————————————————————————————————————————————————————
// 收结果
// ————————————————————————————————————————————————————————

test('不归它测的目标，结果不收', () => {
  const t = tcp({ allNodes: false, nodeIds: ['a'] });
  const w = web();
  const off = tcp({ enabled: false });
  report('b', [round(t.id)]);
  report('a', [round(w.id), round(off.id), round('不存在'), null, 'x', {}]);
  assert.equal(count('probe_results'), 0);
  report('a', [round(t.id)]);
  assert.equal(count('probe_results'), 1);
});

test('采集端会给出的每一种原因，这边都有说法', () => {
  const go = readFileSync(new URL('../../../agent/probe.go', import.meta.url), 'utf8');
  const body = go.slice(go.indexOf('func probeErrorCode'), go.indexOf('// probeTCP'));
  const codes = [
    ...[...body.matchAll(/return "(\w+)"/g)].map((m) => m[1]!),
    ...[...go.matchAll(/Error: "(\w+)"/g)].map((m) => m[1]!),
  ];
  assert.ok(codes.length >= 6, codes.join());
  assert.deepEqual(codes.filter((c) => !probes.ERROR_TEXT[c]), []);
});

test('离谱的数字会被收敛，不会进库', () => {
  const t = tcp();
  report('a', [round(t.id, { sent: 5, lost: 99, rttAvg: 'NaN', rttMax: Infinity, error: '<script>', ageMs: -5000 })]);
  const r = db.prepare('SELECT * FROM probe_results').get() as Record<string, unknown>;
  assert.equal(r.ts, NOW, '时刻不会跑到未来去');
  assert.equal(r.lost, 5);
  assert.equal(r.rtt_sum, 0);
  assert.equal(r.error, '');
});

test('时刻按"多久以前"换算，最多认一小时', () => {
  const t = tcp();
  report('a', [round(t.id, { ageMs: 90_000 }), round(t.id, { ageMs: 5 * HOUR })]);
  const ts = (db.prepare('SELECT ts FROM probe_results ORDER BY ts').all() as Array<{ ts: number }>).map((r) => r.ts);
  assert.deepEqual(ts, [NOW - HOUR, NOW - 90_000]);
});

// ————————————————————————————————————————————————————————
// 汇总
// ————————————————————————————————————————————————————————

const rolled = (res: number) =>
  db.prepare('SELECT ts, sent, lost, rtt_sum, rtt_max, loss_max FROM probe_rollup WHERE res=? ORDER BY ts').all(res)
    .map((r) => ({ ...r })) as Array<Record<string, number>>;

test('收进 5 分钟和 1 小时两档，平均值按收到的包加权', () => {
  const t = tcp();
  const at = NOW - 2 * HOUR + MIN;
  report('a', [round(t.id, { rttAvg: 10, rttMax: 12 })], at);
  // 丢了四个，只剩一个包，它的延迟只该占六分之一的分量
  report('a', [round(t.id, { lost: 4, rttAvg: 100, rttMax: 100 })], at + MIN);
  probes.maintainProbes(KEEP, NOW);

  const want = { ts: NOW - 2 * HOUR, sent: 10, lost: 4, rtt_sum: 150, rtt_max: 100, loss_max: 0.8 };
  assert.deepEqual(rolled(5 * MIN), [want]);
  assert.deepEqual(rolled(HOUR), [want]);
});

test('断网后补报的结果，进到它该在的那个桶里', () => {
  const t = tcp();
  report('a', [round(t.id)], NOW - 58 * MIN);
  probes.maintainProbes(KEEP, NOW + MIN);
  assert.equal(rolled(5 * MIN)[0]!.sent, 5);
  assert.equal(rolled(HOUR)[0]!.sent, 5);

  // 那之后断了网，两分钟后测的这一轮现在才报上来：全丢
  report('a', [round(t.id, { ageMs: 58 * MIN, lost: 5, error: 'timeout' })], NOW + 2 * MIN);
  // 重算之前读到的也不能是错的：回退的那段直接读原始结果
  assert.equal(probes.getNodeProbes({ id: 'a', agentVersion: '0.4.0' }, '7d', NOW + 2 * MIN).probes[0]!.loss, 50);

  probes.maintainProbes(KEEP, NOW + 3 * MIN);
  assert.deepEqual([rolled(5 * MIN)[0]!.sent, rolled(5 * MIN)[0]!.lost], [10, 5]);
  assert.deepEqual([rolled(HOUR)[0]!.sent, rolled(HOUR)[0]!.lost], [10, 5]);
});

test('按保留时长清理，没收进汇总的一条不删', () => {
  const t = tcp();
  report('a', [round(t.id)], NOW - 30 * HOUR);
  report('a', [round(t.id)], NOW - 2 * MIN);
  probes.maintainProbes(KEEP, NOW);
  assert.equal(count('probe_results'), 1, '30 小时前的原始结果清掉');
  assert.equal(rolled(HOUR).length, 1, '但它已经在汇总里了');

  probes.maintainProbes(KEEP, NOW + 40 * DAY);
  assert.equal(rolled(5 * MIN).length, 0);
  assert.equal(rolled(HOUR).length, 2);
});

// ————————————————————————————————————————————————————————
// 曲线
// ————————————————————————————————————————————————————————

test('一轮全丢：丢包 100%，延迟是空的而不是 0', () => {
  const t = tcp();
  report('a', [round(t.id, { lost: 5, error: 'refused' })], NOW - MIN);
  const p = probes.getNodeProbes({ id: 'a', agentVersion: '0.4.0' }, '1h', NOW).probes[0]!;
  assert.deepEqual(p.last, { ts: NOW - MIN, ms: null, loss: 100, error: '连接被拒绝' });
  assert.equal(p.points[0]!.ms, null);
  assert.equal(p.points[0]!.loss, 100);
});

test('没有权限发包不算丢包', () => {
  const t = tcp({ kind: 'icmp' });
  report('a', [round(t.id, { sent: 0, lost: 0, error: 'permission' })], NOW - MIN);
  const p = probes.getNodeProbes({ id: 'a', agentVersion: '0.4.0' }, '1h', NOW).probes[0]!;
  assert.equal(p.loss, null);
  assert.equal(p.last!.loss, null);
  assert.equal(p.last!.error, '没有发 ICMP 的权限');
});

test('步长至少是最长间隔的两倍，慢一拍不会在曲线上留缺口', () => {
  const slow = tcp({ intervalSeconds: 300 });
  tcp();
  // 每轮都比整 5 分钟再晚一点点
  for (let i = 1; i <= 11; i++) report('a', [round(slow.id)], NOW - HOUR + i * (5 * MIN + 1500));
  const view = probes.getNodeProbes({ id: 'a', agentVersion: '0.4.0' }, '1h', NOW);
  assert.equal(view.stepMs, 10 * MIN);
  const ts = view.probes.find((p) => p.id === slow.id)!.points.map((p) => p.ts);
  assert.ok(ts.length >= 5);
  for (let i = 1; i < ts.length; i++) assert.equal(ts[i]! - ts[i - 1]!, view.stepMs);
});

test('长区间把汇总和还没收的原始结果拼起来，不重不漏', () => {
  const t = tcp();
  for (let i = 0; i < 180; i++) report('a', [round(t.id)], NOW - 3 * HOUR + i * MIN);
  probes.maintainProbes(KEEP, NOW - 20 * MIN);
  for (const range of ['1h', '6h', '24h', '7d', '30d'] as const) {
    const p = probes.getNodeProbes({ id: 'a', agentVersion: '0.4.0' }, range, NOW).probes[0]!;
    assert.equal(p.ms, 40, range);
    assert.equal(p.loss, 0, range);
  }
  const sent = db.prepare('SELECT SUM(sent) AS n FROM probe_rollup WHERE res=?').get(5 * MIN) as { n: number };
  assert.equal(sent.n, 155 * 5, '最后 25 分钟还没收');
});

test('没有管理权限的人看不到地址', () => {
  tcp({ host: '2001:db8::1' });
  const view = probes.getNodeProbes({ id: 'a', agentVersion: '0.4.0' }, '1h', NOW);
  assert.equal(view.probes[0]!.address, '[2001:db8::1]:443');
  assert.equal(JSON.stringify(probes.hideAddresses(view)).includes('2001:db8'), false);
});

// ————————————————————————————————————————————————————————
// 网址
// ————————————————————————————————————————————————————————

async function serve(handler: RequestListener, run: (url: string) => Promise<void>) {
  const srv: Server = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await run(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
}

test('2xx、3xx 算活着，不跟着跳转；4xx、5xx 算打不开', async () => {
  const hits: string[] = [];
  await serve(
    (req, res) => {
      hits.push(req.url!);
      const code = Number(req.url!.slice(1)) || 200;
      res.writeHead(code, code === 302 ? { location: '/200' } : {}).end('x');
    },
    async (base) => {
      const got = [];
      for (const code of [200, 302, 404, 503]) got.push(await site.checkSite(`${base}/${code}`));
      assert.deepEqual(got.map((r) => [r.ok, r.status]), [[true, 200], [true, 302], [false, 404], [false, 503]]);
      assert.equal(got[3]!.error, '返回 HTTP 503');
      assert.deepEqual(hits, ['/200', '/302', '/404', '/503']);
    },
  );
});

test('不回话的对端有总时限；端口没开说得出原因', async () => {
  let dead = '';
  await serve(
    () => {},
    async (base) => {
      dead = base;
      const r = await site.checkSite(base, 200);
      assert.equal(r.ok, false);
      assert.match(r.error, /没有响应/);
    },
  );
  assert.equal((await site.checkSite(dead)).error, '连接被拒绝');
});

test('证书校验不过算打不开，但到期日照样读得到', async (t) => {
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '10',
      '-subj', '/CN=localhost', '-keyout', key, '-out', cert,
    ], { stdio: 'ignore' });
  } catch {
    t.skip('这台机器上没有 openssl');
    return;
  }
  const srv = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_, res) => res.end('ok'));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const r = await site.checkSite(`https://127.0.0.1:${(srv.address() as AddressInfo).port}/`);
    assert.equal(r.ok, false);
    assert.equal(r.error, '用的是自签证书');
    assert.ok(Math.abs(r.certExpiresAt - (Date.now() + 10 * DAY)) < HOUR);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

const good = { ok: true, status: 200, ms: 50, error: '', certExpiresAt: NOW + 60 * DAY };
const down = { ok: false, status: 502, ms: 10, error: '返回 HTTP 502', certExpiresAt: 0 };
const state = (now = NOW) => probes.listSites(now)[0]!;

test('失败一次先存疑，连着两次才算打不开', () => {
  const w = web();
  assert.equal(state().state, 'pending');
  probes.recordSiteCheck(w.id, good, NOW);
  assert.equal(state().state, 'up');
  probes.recordSiteCheck(w.id, down, NOW + MIN);
  assert.equal(state().state, 'shaky');
  probes.recordSiteCheck(w.id, down, NOW + 2 * MIN);
  const s = state(NOW + 2 * MIN);
  assert.equal(s.state, 'down');
  assert.equal(s.downSince, NOW + MIN, '从第一次失败算起');
  assert.equal(s.certExpiresAt, good.certExpiresAt, '没握上手就沿用上次的到期日');
  probes.recordSiteCheck(w.id, good, NOW + 3 * MIN);
  assert.equal(state().state, 'up');
  assert.equal(state().downSince, 0);
});

test('可用率向下取：断过一次就不会写成 100%', () => {
  const w = web();
  assert.equal(state().uptime24h, null);
  const ins = db.prepare(
    "INSERT INTO probe_results (target_id,node_id,ts,sent,lost) VALUES (?, '', ?, 1, ?)",
  );
  db.exec('BEGIN');
  for (let i = 0; i < 1440; i++) ins.run(w.id, NOW - DAY + (i + 1) * MIN, i === 700 ? 1 : 0);
  db.exec('COMMIT');
  assert.equal(state().uptime24h, 99.93);
  probes.maintainProbes(KEEP, NOW);
  assert.equal(state().uptime30d, 99.93);
});

test('换了网址，旧网址的状态和证书不留着', () => {
  const w = web();
  probes.recordSiteCheck(w.id, good, NOW);
  probes.updateTarget(w.id, { name: '改个名' });
  assert.equal(state().state, 'up');
  probes.updateTarget(w.id, { url: 'https://example.org/' });
  assert.equal(state().state, 'pending');
  assert.equal(state().certExpiresAt, 0);
});

test('到点才测，正在测的不重复发起，测的途中换了网址就作废', async () => {
  let hits = 0;
  await serve(
    (_, res) => {
      hits++;
      setTimeout(() => res.end('ok'), 60);
    },
    async (base) => {
      const w = web(`${base}/a`);
      web(`${base}/off`, { enabled: false });
      let now = NOW;
      const opts = { now: () => now };

      const [first, second] = await Promise.all([probes.runSiteChecks(opts), probes.runSiteChecks(opts)]);
      assert.deepEqual([first, second, hits], [1, 0, 1]);
      now += 59_000;
      assert.equal(await probes.runSiteChecks(opts), 0);
      now += 1_000;
      assert.equal(await probes.runSiteChecks(opts), 1);
      assert.equal(state().state, 'up');

      now += MIN;
      const running = probes.runSiteChecks(opts);
      probes.updateTarget(w.id, { url: `${base}/b` });
      await running;
      assert.equal(state().state, 'pending', '旧网址的结果不能记到新网址头上');
    },
  );
});

test('关掉模拟器时，演示用的探测目标跟着清掉，自己加的留着', async () => {
  const { purgeSimulatedData, DEMO_PREFIX } = await import('./db.js');
  db.exec("UPDATE nodes SET source='agent'");
  const { seedProbes } = await import('./sim/probes-demo.js');
  const mine = tcp();
  seedProbes(['a'], NOW);
  assert.ok(count('probe_rollup') > 0);
  assert.ok(probes.listTargets().some((t) => t.id.startsWith(DEMO_PREFIX)));
  const started = await probes.runSiteChecks({ now: () => NOW });
  assert.equal(started, 0, '编出来的网址不能真去请求');
  purgeSimulatedData();
  assert.deepEqual(probes.listTargets().map((t) => t.id), [mine.id]);
  assert.equal(count('probe_rollup') + count('probe_results') + count('probe_sites'), 0);
});
