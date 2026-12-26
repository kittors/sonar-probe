import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/*
 * 告警的状态机。
 *
 * 这里锁的主要是"不该响的时候别响"：漏报会被发现，刷屏则会让人直接把通知关掉，
 * 从此连该响的也听不见。
 */

const MIN = 60_000;
const DAY = 86_400_000;
const TB = 1000 ** 4;
/** 面板早就起来了，不受启动宽限影响 */
const LONG_AGO = 0;

let dir: string;
let db: import('node:sqlite').DatabaseSync;
let alerts: typeof import('./alerts.js');
let settings: typeof import('./settings.js');
let rules: typeof import('./traffic-rules.js');
let notify: typeof import('./notify.js');
let probes: typeof import('./probes.js');
let NOW: number;

interface Seed {
  lastSeen?: number;
  diskUsed?: number;
  quota?: number;
  expireAt?: number;
  createdAt?: number;
}

function node(id: string, v: Seed = {}) {
  const seen = v.lastSeen ?? NOW;
  db.prepare(
    `INSERT INTO nodes (id, name, hostname, ip, disk_total, cpu_cores, mem_total, traffic_quota, expire_at, last_seen, created_at)
     VALUES (?, ?, ?, '192.0.2.1', 100, 2, 1000, ?, ?, ?, ?)`,
  ).run(id, id, id, v.quota ?? 0, v.expireAt ?? 0, seen, v.createdAt ?? NOW - 30 * DAY);
  db.prepare(
    `INSERT INTO metrics (node_id, ts, cpu, mem_used, swap_used, disk_used, load1, load5, load15,
       net_rx, net_tx, net_rx_total, net_tx_total, tcp_conns, udp_conns, processes, uptime)
     VALUES (?, ?, 1, 1, 0, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1)`,
  ).run(id, seen, v.diskUsed ?? 10);
}

const seenAt = (id: string, ts: number) => db.prepare('UPDATE nodes SET last_seen=? WHERE id=?').run(ts, id);
const diskAt = (id: string, used: number) => db.prepare('UPDATE metrics SET disk_used=? WHERE node_id=?').run(used, id);
function traffic(id: string, bytes: number, day = settings.dayKeyIn('UTC', NOW)) {
  db.prepare('INSERT OR REPLACE INTO daily_traffic (node_id, day, rx, tx) VALUES (?, ?, ?, 0)').run(id, day, bytes);
}

/** 跑一轮，只留文字 */
const run = (now = NOW, bootAt = LONG_AGO) => alerts.runAlertCycle({ now, bootAt }).map((e) => e.message);

/** 只看某一类，免得每个用例都要先把别的条件摆平 */
function only(
  kind: 'Offline' | 'Disk' | 'Quota' | 'Forecast' | 'Expiry' | 'Site' | 'Cert' | 'Loss' | 'none',
  extra = {},
) {
  settings.updateSettings({
    alertOffline: kind === 'Offline',
    alertDisk: kind === 'Disk',
    alertQuota: kind === 'Quota',
    alertForecast: kind === 'Forecast',
    alertExpiry: kind === 'Expiry',
    alertSite: kind === 'Site',
    alertCert: kind === 'Cert',
    alertLoss: kind === 'Loss',
    ...extra,
  });
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sonar-alerts-'));
  process.env.SONAR_DB = join(dir, 'test.db');
  db = (await import('./db.js')).db;
  settings = await import('./settings.js');
  alerts = await import('./alerts.js');
  rules = await import('./traffic-rules.js');
  notify = await import('./notify.js');
  probes = await import('./probes.js');
});

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  NOW = Date.now();
  for (const t of ['nodes', 'metrics', 'daily_traffic', 'traffic_rules', 'alert_states', 'events', 'settings', 'notify_channels', 'notify_outbox',
    'probe_targets', 'probe_assignments', 'probe_results', 'probe_sites']) {
    db.exec(`DELETE FROM ${t}`);
  }
  settings.invalidateSettingsCache();
});

// —— 离线与恢复

test('离线：到时间才说，只说一次；恢复时说一次并带上离线时长', () => {
  only('Offline');
  node('a');
  assert.deepEqual(run(NOW + 2 * MIN), [], '两分钟还不到门槛');

  const first = run(NOW + 4 * MIN);
  assert.equal(first.length, 1);
  assert.match(first[0]!, /^a 已离线 4 分钟/);
  assert.deepEqual(run(NOW + 5 * MIN), [], '同一次离线不重复说');
  assert.deepEqual(run(NOW + 600 * MIN), [], '离线再久也不重复说');

  seenAt('a', NOW + 601 * MIN);
  assert.deepEqual(run(NOW + 601 * MIN), ['a 恢复在线，离线了 10 小时 1 分钟']);
  assert.deepEqual(run(NOW + 602 * MIN), []);
});

test('反复掉线：冷却期内不再响，也不会冒出没头没尾的"恢复"', () => {
  only('Offline');
  node('a');
  assert.equal(run(NOW + 4 * MIN).length, 1);
  seenAt('a', NOW + 5 * MIN);
  assert.equal(run(NOW + 5 * MIN).length, 1);

  // 第二次掉线在冷却期内，又自己好了 —— 全程安静
  assert.deepEqual(run(NOW + 10 * MIN), []);
  seenAt('a', NOW + 12 * MIN);
  assert.deepEqual(run(NOW + 12 * MIN), []);

  // 第三次掉线熬过了冷却期，这时该说了
  assert.deepEqual(run(NOW + 20 * MIN), []);
  assert.match(run(NOW + 34 * MIN)[0]!, /^a 已离线 22 分钟/);
});

test('面板刚重启：不把所有机器报成离线，也不把真离线的误报成恢复', () => {
  only('Offline');
  node('gone');
  assert.equal(run(NOW + 4 * MIN).length, 1);
  node('fine');

  // 面板停了一小时，这会儿刚起来，两台的最后上报都是一小时前
  const boot = NOW + 60 * MIN;
  assert.deepEqual(run(boot + 1000, boot), []);
  seenAt('fine', boot + 5000);
  assert.deepEqual(run(boot + 10_000, boot), []);
  assert.deepEqual(run(boot + 4 * MIN, boot).filter((m) => m.startsWith('gone')), [], 'gone 早就说过了');

  seenAt('gone', boot + 4 * MIN);
  assert.match(run(boot + 4 * MIN + 1000, boot).join(), /gone 恢复在线/);
});

test('关掉离线告警或删掉机器：静静收尾，不发恢复', () => {
  only('Offline');
  node('a');
  assert.equal(run(NOW + 4 * MIN).length, 1);
  only('none');
  assert.deepEqual(run(NOW + 5 * MIN), []);

  only('Offline', { alertCooldownMinutes: 0 });
  assert.equal(run(NOW + 6 * MIN).length, 1);
  db.exec("DELETE FROM nodes WHERE id='a'");
  assert.deepEqual(run(NOW + 7 * MIN), []);
});

// —— 磁盘

test('磁盘：在线上来回晃不会反复响，回落够多才算恢复', () => {
  only('Disk', { alertCooldownMinutes: 0 });
  node('a', { diskUsed: 91 });
  assert.match(run()[0]!, /磁盘已用 91%/);
  diskAt('a', 88);
  assert.deepEqual(run(), [], '低于 90 但还没回落到 85');
  diskAt('a', 92);
  assert.deepEqual(run(), [], '没恢复过，就还是同一次');
  diskAt('a', 80);
  assert.deepEqual(run(), ['a 磁盘回落到 80%']);
});

test('机器离线后磁盘数字是旧的，不拿它判恢复', () => {
  only('Disk');
  node('a', { diskUsed: 95 });
  assert.equal(run().length, 1);
  diskAt('a', 10);
  assert.deepEqual(run(NOW + 10 * MIN), []);
});

// —— 配额

test('配额：每一档说一次，一口气跨过几档只说最高的', () => {
  only('Quota');
  node('a', { quota: TB });
  traffic('a', 0.5 * TB);
  assert.deepEqual(run(), []);
  traffic('a', 0.82 * TB);
  assert.match(run()[0]!, /已用 82%（820 GB \/ 1\.00 TB）/);
  traffic('a', 0.9 * TB);
  assert.deepEqual(run(), [], '还在同一档');

  traffic('a', 1.2 * TB);
  const over = run();
  assert.equal(over.length, 1);
  assert.match(over[0]!, /超出配额.*120%/);
  assert.deepEqual(run(), []);
});

test('配额：换了套餐就重新算，掉回档位以下再升上来不重复说', () => {
  only('Quota');
  node('a', { quota: TB });
  traffic('a', 0.85 * TB);
  assert.equal(run().length, 1);

  // 人工校准把用量调低，又涨回来
  traffic('a', 0.7 * TB);
  assert.deepEqual(run(), []);
  traffic('a', 0.86 * TB);
  assert.deepEqual(run(), []);

  db.exec(`UPDATE nodes SET traffic_quota=${2 * TB}`);
  assert.deepEqual(run(), []);
  traffic('a', 1.7 * TB);
  assert.equal(run().length, 1);
});

// —— 预测

test('预测：周期结束前会用完就提醒，一个周期只说一次', () => {
  only('Forecast');
  // 重置日定在 20 天后，免得用例在月底跑的时候周期只剩几个小时
  node('a', { quota: TB });
  db.prepare('UPDATE nodes SET billing_day=?').run(new Date(NOW + 20 * DAY).getUTCDate());
  for (let i = 0; i <= 3; i++) traffic('a', 0.1 * TB, settings.dayKeyIn('UTC', NOW - i * DAY));
  const said = run();
  assert.equal(said.length, 1);
  assert.match(said[0]!, /配额预计 \d\d-\d\d 用完，而 \d\d-\d\d 才重置/);
  assert.deepEqual(run(), []);
});

// —— 到期

test('到期：7 天、3 天、1 天、已过期各说一次，续费后不再说', () => {
  only('Expiry');
  const at = NOW + 10 * DAY;
  node('a', { expireAt: at });
  assert.deepEqual(run(), []);
  assert.match(run(at - 6.5 * DAY)[0]!, /还有 7 天到期/);
  assert.deepEqual(run(at - 5 * DAY), []);
  assert.match(run(at - 2.5 * DAY)[0]!, /还有 3 天到期/);
  assert.match(run(at - 0.5 * DAY)[0]!, /还有 1 天到期/);
  assert.match(run(at + 1000)[0]!, /已于 \d\d-\d\d 到期/);
  assert.deepEqual(run(at + 30 * DAY), []);

  db.prepare('UPDATE nodes SET expire_at=?').run(at + 365 * DAY);
  assert.deepEqual(run(at + 30 * DAY), []);
});

// —— 流量规则

test('全局流量规则：A 机触发过，同周期里 B 机越界照样要说', () => {
  only('none');
  node('a');
  node('b');
  const rule = rules.createTrafficRule({ nodeId: '', scope: 'day', threshold: TB, compare: 'absolute', note: '', createdBy: 't' });
  traffic('a', 2 * TB);
  assert.match(run().join(), /^a 今日流量超过设定的 1\.00 TB/);
  traffic('b', 2 * TB);
  assert.match(run().join(), /^b 今日流量/);
  assert.deepEqual(run(), []);
  assert.equal(rules.listTrafficRules().find((r) => r.id === rule.id)!.fireCount, 2);
});

test('按配额百分比的月规则跟着账单周期走，不是自然月', () => {
  only('none');
  node('a', { quota: TB });
  // 今天就是重置日：昨天及以前的用量都属于上个周期
  db.prepare('UPDATE nodes SET billing_day=?').run(new Date(NOW).getUTCDate());
  traffic('a', 0.9 * TB, settings.dayKeyIn('UTC', NOW - DAY));
  traffic('a', 0.1 * TB);
  rules.createTrafficRule({ nodeId: 'a', scope: 'month', threshold: 50, compare: 'quota', note: '', createdBy: 't' });
  assert.deepEqual(run(), []);
  traffic('a', 0.6 * TB);
  assert.match(run()[0]!, /本周期流量达到配额的 50%/);
});

// —— 和推送衔接

test('一轮里的几条合成一批；没配渠道时只进事件流', () => {
  only('Offline');
  node('a');
  node('b');
  assert.equal(run(NOW + 4 * MIN).length, 2);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM notify_outbox').get() as { n: number }).n, 0);

  notify.createChannel({ kind: 'webhook', url: 'http://127.0.0.1:1/hook' });
  seenAt('a', NOW + 5 * MIN);
  seenAt('b', NOW + 5 * MIN);
  assert.equal(run(NOW + 5 * MIN).length, 2);
  const batches = db.prepare('SELECT notes FROM notify_outbox').all() as Array<{ notes: string }>;
  assert.equal(batches.length, 1);
  assert.equal(JSON.parse(batches[0]!.notes).length, 2);
});

test('补发给新渠道的只有已经说过、此刻仍成立的那些', () => {
  only('Offline');
  node('a');
  node('b');
  run(NOW + 4 * MIN);
  seenAt('b', NOW + 5 * MIN);
  run(NOW + 5 * MIN);
  const now = NOW + 6 * MIN;
  const list = alerts.ongoingAlerts({ now, bootAt: LONG_AGO });
  assert.deepEqual(list.map((n) => [n.nodeId, n.status]), [['a', 'ongoing']]);
});

test('配额换档之后掉回去再回来，补发时仍然算数', () => {
  only('Quota');
  node('a', { quota: TB });
  traffic('a', 0.85 * TB);
  run();
  traffic('a', 0.5 * TB);
  run();
  assert.equal(alerts.ongoingAlerts({ now: NOW, bootAt: LONG_AGO }).length, 0);
  traffic('a', 0.85 * TB);
  run();
  assert.equal(alerts.ongoingAlerts({ now: NOW, bootAt: LONG_AGO }).length, 1);
});

// —— 网址与证书

const web = () => probes.createTarget({ name: '官网', kind: 'http', url: 'https://example.com/' }, NOW);
const check = (id: string, ok: boolean, at: number, certExpiresAt = 0) =>
  probes.recordSiteCheck(
    id,
    { ok, status: ok ? 200 : 502, ms: 20, error: ok ? '' : '返回 HTTP 502', certExpiresAt },
    at,
  );

test('网址：失败一次不响，连着两次才说，恢复时带上中断了多久', () => {
  only('Site');
  const { id } = web();
  assert.deepEqual(run(), [], '还没测过，不能算打不开');
  check(id, true, NOW);
  assert.deepEqual(run(), []);
  check(id, false, NOW + MIN);
  assert.deepEqual(run(NOW + MIN), []);
  check(id, false, NOW + 2 * MIN);
  const [down, ...rest] = run(NOW + 2 * MIN);
  assert.match(down!, /^官网 打不开：返回 HTTP 502，从 /);
  assert.equal(rest.length, 0);
  check(id, false, NOW + 3 * MIN);
  assert.deepEqual(run(NOW + 3 * MIN), []);
  check(id, true, NOW + 11 * MIN);
  assert.deepEqual(run(NOW + 11 * MIN), ['官网 恢复访问，中断了 10 分钟']);

  const ev = db.prepare("SELECT node_id FROM events WHERE kind='site' LIMIT 1").get() as { node_id: unknown };
  assert.equal(ev.node_id, null, '不属于哪台机器，事件里不能挂一个空的机器链接');
});

test('网址挂着的时候把它删了、停了、关了告警：安静收尾，不报"恢复"', () => {
  const ways: Array<(id: string) => void> = [
    (id) => probes.deleteTarget(id),
    (id) => probes.updateTarget(id, { enabled: false }),
    () => settings.updateSettings({ alertSite: false }),
  ];
  for (const stop of ways) {
    only('Site');
    db.exec('DELETE FROM alert_states');
    db.exec('DELETE FROM probe_targets');
    const { id } = web();
    check(id, false, NOW);
    check(id, false, NOW + MIN);
    assert.equal(run(NOW + MIN).length, 1);
    stop(id);
    assert.deepEqual(run(NOW + 2 * MIN), []);
    assert.equal((db.prepare('SELECT active FROM alert_states').get() as { active: number }).active, 0);
  }
});

test('证书：14、7、3、1 天和过期各说一次，换了新证书就重新算', () => {
  only('Cert');
  const { id } = web();
  const expires = NOW + 20 * DAY;
  check(id, true, NOW, expires);
  const said: string[] = [];
  for (let d = 0; d <= 22; d++) {
    // 证书过期之后站点打不开，拿到的到期日还是那一张的
    check(id, d < 20, NOW + d * DAY, expires);
    said.push(...run(NOW + d * DAY).map((m) => m.replace(/（.*/, '').replace(/已于 .* 过期/, '已过期')));
  }
  assert.deepEqual(said, [
    '官网 的证书还有 14 天过期',
    '官网 的证书还有 7 天过期',
    '官网 的证书还有 3 天过期',
    '官网 的证书还有 1 天过期',
    '官网 的证书已过期',
  ]);
  check(id, true, NOW + 23 * DAY, NOW + 113 * DAY);
  assert.deepEqual(run(NOW + 23 * DAY), [], '续上了');
  check(id, true, NOW + 107 * DAY, NOW + 113 * DAY);
  assert.match(run(NOW + 107 * DAY)[0]!, /还有 6 天过期/);
});

// —— 丢包

const line = (extra = {}) =>
  probes.createTarget({ name: '香港入口', kind: 'icmp', host: 'hk.example.com', ...extra }, NOW);
/** 从 from 起每分钟一轮，每轮五个包，lost 是每轮丢几个 */
function rounds(targetId: string, nodeId: string, from: number, lost: number[], error = '') {
  lost.forEach((n, i) =>
    probes.handleAgentProbes(
      nodeId,
      { probeRev: 'x', probeResults: [{ id: targetId, ageMs: 0, sent: 5, lost: n, rttAvg: 30, rttMax: 40, error }] },
      true,
      from + i * MIN,
    ),
  );
}

test('丢包：一直在丢才说，抖一下不算；回落到告警线一半以下才算恢复', () => {
  only('Loss', { lossWarnPercent: 20 });
  node('a');
  const { id } = line();
  rounds(id, 'a', NOW, [0, 0, 5, 0, 0]);
  assert.deepEqual(run(NOW + 4 * MIN), [], '合计 20%，但只有一轮在丢');

  rounds(id, 'a', NOW + 5 * MIN, [2, 1, 2, 2, 1]);
  assert.deepEqual(run(NOW + 9 * MIN), ['a 到「香港入口」近 5 分钟丢包 32%']);
  assert.deepEqual(run(NOW + 9 * MIN), []);

  // 降到 16%：低于告警线，但还没好
  rounds(id, 'a', NOW + 10 * MIN, [1, 1, 0, 1, 1]);
  assert.deepEqual(run(NOW + 14 * MIN), []);
  rounds(id, 'a', NOW + 15 * MIN, [0, 0, 0, 1, 0]);
  assert.deepEqual(run(NOW + 19 * MIN), ['a 到「香港入口」恢复正常，近 5 分钟丢包 4%']);
});

test('丢包：完全不通时说"不通"并带上原因', () => {
  only('Loss');
  node('a');
  const { id } = line();
  rounds(id, 'a', NOW, [5, 5, 5, 5, 5], 'dns');
  assert.deepEqual(run(NOW + 4 * MIN), ['a 到「香港入口」已经 5 分钟不通（域名解析不到）']);
});

test('丢包：刚加上的目标、没权限测的机器、失联的机器，都不下结论', () => {
  only('Loss');
  node('a');
  const { id } = line();
  rounds(id, 'a', NOW, [5, 5]);
  assert.deepEqual(run(NOW + MIN), [], '才两轮');
  rounds(id, 'a', NOW + 2 * MIN, [5, 5, 5]);
  assert.equal(run(NOW + 4 * MIN).length, 1);
  assert.deepEqual(run(NOW + 60 * MIN), [], '之后一轮都没报上来：不是恢复，也不再响');
  assert.equal((db.prepare('SELECT active FROM alert_states').get() as { active: number }).active, 1);

  node('b');
  for (let i = 0; i < 5; i++) {
    probes.handleAgentProbes(
      'b',
      { probeRev: 'x', probeResults: [{ id, ageMs: 0, sent: 0, lost: 0, error: 'permission' }] },
      true,
      NOW + i * MIN,
    );
  }
  db.exec("DELETE FROM alert_states");
  assert.equal(run(NOW + 4 * MIN).filter((m) => m.startsWith('b')).length, 0);
});

test('丢包：不再让这台机器测了，就安静收尾', () => {
  only('Loss');
  node('a');
  node('b');
  const { id } = line();
  rounds(id, 'a', NOW, [5, 5, 5, 5, 5]);
  assert.equal(run(NOW + 4 * MIN).length, 1);
  probes.updateTarget(id, { allNodes: false, nodeIds: ['b'] });
  assert.deepEqual(run(NOW + 5 * MIN), []);
  assert.equal((db.prepare('SELECT active FROM alert_states').get() as { active: number }).active, 0);
});

test('推送内容里带着探测目标的名字，机器名留空也不影响', () => {
  only('Site');
  const channel = notify.createChannel({ kind: 'webhook', name: 'w', url: 'https://example.com/hook' });
  const { id } = web();
  check(id, false, NOW);
  check(id, false, NOW + MIN);
  run(NOW + MIN);
  const row = db.prepare('SELECT notes FROM notify_outbox WHERE channel_id=?').get(channel.id) as { notes: string };
  const [note] = JSON.parse(row.notes) as Array<Record<string, unknown>>;
  assert.equal(note!.target, '官网');
  assert.equal(note!.nodeId, '');
});
