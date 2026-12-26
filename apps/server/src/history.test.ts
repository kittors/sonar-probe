import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/*
 * 长期历史。
 *
 * 降采样错了不会报错，只会画出一条看起来很合理的曲线。所以这里用手算得出来的数字去核对，
 * 并且锁住最贵的那种失败：原始采样被清掉了，而它还没进长期历史 —— 那一段永远补不回来。
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** 整点，方便手算桶边界 */
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const NODE = 'n1';

let dir: string;
let db: import('node:sqlite').DatabaseSync;
let history: typeof import('./history.js');

function sample(ts: number, v: { cpu?: number; rx?: number; mem?: number; temp?: number | null } = {}, node = NODE) {
  db.prepare(
    `INSERT INTO metrics (node_id, ts, cpu, mem_used, swap_used, disk_used, load1, load5, load15,
       net_rx, net_tx, net_rx_total, net_tx_total, tcp_conns, udp_conns, processes, uptime, temp_c)
     VALUES (?, ?, ?, ?, 0, 100, 1, 1, 1, ?, 0, 0, 0, 10, 1, 50, 1, ?)`,
  ).run(node, ts, v.cpu ?? 0, v.mem ?? 1000, v.rx ?? 0, v.temp ?? null);
}

const rows = (res: number, node = NODE) =>
  db
    .prepare('SELECT * FROM metrics_rollup WHERE node_id=? AND res=? ORDER BY ts')
    .all(node, res) as Array<Record<string, number>>;
const rawCount = () => (db.prepare('SELECT COUNT(*) AS n FROM metrics').get() as { n: number }).n;

const KEEP = { rawHours: 26, fineDays: 35, coarseDays: 730 };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sonar-history-'));
  process.env.SONAR_DB = join(dir, 'test.db');
  db = (await import('./db.js')).db;
  history = await import('./history.js');
});

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  db.exec('DELETE FROM metrics; DELETE FROM metrics_rollup; DELETE FROM meta;');
});

test('5 分钟桶：均值、峰值、样本数都对得上手算', () => {
  sample(T0, { cpu: 10, rx: 100 });
  sample(T0 + MIN, { cpu: 20, rx: 300 });
  sample(T0 + 4 * MIN, { cpu: 90, rx: 200 });
  history.rollupMetrics(T0 + 6 * MIN);

  const [b, ...rest] = rows(history.FINE_MS);
  assert.equal(rest.length, 0);
  assert.equal(b!.ts, T0);
  assert.equal(b!.samples, 3);
  assert.equal(b!.cpu, 40);
  assert.equal(b!.cpu_max, 90);
  assert.equal(b!.net_rx, 200);
  assert.equal(b!.net_rx_max, 300);
});

test('还没结束的桶不收，等它结束再收完整的', () => {
  sample(T0, { cpu: 10 });
  history.rollupMetrics(T0 + 3 * MIN);
  assert.equal(rows(history.FINE_MS).length, 0);

  sample(T0 + 4 * MIN, { cpu: 30 });
  history.rollupMetrics(T0 + 5 * MIN + 20_000);
  assert.equal(rows(history.FINE_MS)[0]!.cpu, 20);
  assert.equal(rows(history.FINE_MS)[0]!.samples, 2);
});

test('小时桶按样本数加权，不是把 12 个桶简单平均', () => {
  // 第一个 5 分钟有 4 个样本都是 10，第二个只有 1 个样本是 60（中途掉线）
  for (let i = 0; i < 4; i++) sample(T0 + i * MIN, { cpu: 10 });
  sample(T0 + 6 * MIN, { cpu: 60 });
  history.rollupMetrics(T0 + HOUR + MIN);

  const [h] = rows(history.COARSE_MS);
  assert.equal(h!.samples, 5);
  // 加权 (4*10 + 60) / 5 = 20；简单平均会得到 35
  assert.equal(h!.cpu, 20);
  assert.equal(h!.cpu_max, 60);
});

test('小时没走完就没有小时桶', () => {
  sample(T0, { cpu: 10 });
  history.rollupMetrics(T0 + 50 * MIN);
  assert.equal(rows(history.COARSE_MS).length, 0);
});

test('读不到温度的机器保持为空，不能算成 0 度', () => {
  sample(T0, { temp: null });
  sample(T0 + MIN, { temp: 50 });
  sample(T0 + 2 * MIN, { temp: null }, 'vm');
  history.rollupMetrics(T0 + HOUR + MIN);
  assert.equal(rows(history.FINE_MS)[0]!.temp_c, 50);
  assert.equal(rows(history.FINE_MS, 'vm')[0]!.temp_c, null);
});

test('每分钟跑一次和停机几天后一次补齐，结果完全一样', () => {
  const end = T0 + 5 * HOUR;
  for (let t = T0; t < end; t += MIN) sample(t, { cpu: (t / MIN) % 97, rx: (t / MIN) % 1013 });

  for (let t = T0; t <= end + MIN; t += MIN) history.rollupMetrics(t);
  const stepwise = [rows(history.FINE_MS), rows(history.COARSE_MS)];

  db.exec('DELETE FROM metrics_rollup; DELETE FROM meta;');
  history.rollupMetrics(end + MIN);
  assert.deepEqual([rows(history.FINE_MS), rows(history.COARSE_MS)], stepwise);
  assert.equal(stepwise[0]!.length, 60);
  assert.equal(stepwise[1]!.length, 5);
});

test('清理：过期的原始采样收完才删，长期历史留着', () => {
  // 多走一分钟：整点那一刻最后一个桶还没收尾
  const now = T0 + 3 * DAY + MIN;
  for (let t = T0; t < now; t += MIN) sample(t, { cpu: 5 });
  history.maintainHistory(KEEP, now);

  const oldest = (db.prepare('SELECT MIN(ts) AS ts FROM metrics').get() as { ts: number }).ts;
  assert.equal(oldest, now - 26 * HOUR);
  assert.equal(rows(history.FINE_MS)[0]!.ts, T0);
  assert.equal(rows(history.COARSE_MS).length, 72);
});

test('降采样失败时一条原始采样都不能删', () => {
  for (let t = T0; t < T0 + 2 * DAY; t += 10 * MIN) sample(t);
  const before = rawCount();
  db.exec('ALTER TABLE metrics_rollup RENAME TO metrics_rollup_gone');
  try {
    assert.throws(() => history.maintainHistory(KEEP, T0 + 5 * DAY));
  } finally {
    db.exec('ALTER TABLE metrics_rollup_gone RENAME TO metrics_rollup');
  }
  assert.equal(rawCount(), before);

  // 修好之后从断点接上，数据一条不少
  history.maintainHistory(KEEP, T0 + 5 * DAY);
  assert.equal(rows(history.COARSE_MS).length, 48);
});

test('两级历史各按自己的保留期清理，0 表示永久', () => {
  const now = T0 + 60 * DAY;
  for (let t = T0; t < now; t += 6 * HOUR) sample(t);
  history.maintainHistory({ ...KEEP, coarseDays: 0 }, now);
  assert.ok(rows(history.FINE_MS)[0]!.ts >= now - 35 * DAY);
  assert.equal(rows(history.COARSE_MS)[0]!.ts, T0);

  history.maintainHistory({ ...KEEP, coarseDays: 31 }, now);
  assert.ok(rows(history.COARSE_MS)[0]!.ts >= now - 31 * DAY);
});

test('7 天曲线：15 分钟一个点，最近没收进去的那段也要接上', () => {
  const now = T0 + 8 * DAY + 7 * MIN;
  for (let t = T0; t <= now; t += MIN) sample(t, { cpu: 50 });
  // 最后一分钟的尖峰还没进降采样表，曲线上必须已经看得到
  sample(now + 1000, { cpu: 99 });
  history.maintainHistory(KEEP, now + 2000);

  const pts = history.getLongHistory(NODE, '7d', now + 2000);
  assert.equal(pts.length, 7 * 96 + 1);
  assert.equal(pts[1]!.ts - pts[0]!.ts, 15 * MIN);
  assert.equal(pts[0]!.cpu, 50);
  const last = pts.at(-1)!;
  assert.equal(last.ts, T0 + 8 * DAY);
  assert.equal(last.peak!.cpu, 99);
  assert.ok(!('netRxTotal' in last), '累计流量做平均没有意义，不该出现');
});

test('30 天曲线：小时一个点，不重复计算水位两侧的数据', () => {
  const now = T0 + 31 * DAY + 25 * MIN;
  for (let t = T0; t <= now; t += 5 * MIN) sample(t, { cpu: 10, rx: 1000 });
  history.maintainHistory(KEEP, now);

  const pts = history.getLongHistory(NODE, '30d', now);
  assert.equal(pts.length, 30 * 24 + 1);
  assert.ok(pts.every((p) => p.cpu === 10 && p.netRx === 1000));
  assert.equal(pts.at(-1)!.ts, T0 + 31 * DAY);
});

test('失联的那段没有点，不拿 0 去填', () => {
  const now = T0 + 7 * DAY;
  for (let t = T0; t < now; t += 5 * MIN) {
    if (t >= T0 + 2 * DAY && t < T0 + 3 * DAY) continue;
    sample(t, { cpu: 10 });
  }
  history.maintainHistory(KEEP, now);
  const pts = history.getLongHistory(NODE, '7d', now);
  assert.ok(!pts.some((p) => p.ts >= T0 + 2 * DAY && p.ts < T0 + 3 * DAY));
  assert.ok(pts.length > 500);
});
