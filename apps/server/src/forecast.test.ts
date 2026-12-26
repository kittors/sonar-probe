import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forecastTraffic } from './forecast.js';
import { dayKeyIn, dayStartIn } from './tz.js';

const DAY = 86_400_000;
const GB = 1e9;
const NOW = Date.UTC(2026, 7, 23, 12);

const base = {
  now: NOW,
  used: 100 * GB,
  quota: 1000 * GB,
  cycleEnd: NOW + 10 * DAY,
  windowStart: NOW - 3.5 * DAY,
  windowBytes: 0,
  dayKey: (ts: number) => dayKeyIn('UTC', ts),
};

test('不限量的机器不预测', () => {
  assert.equal(forecastTraffic({ ...base, quota: 0 }), null);
});

test('够用：给出周期结束时的预计总量，不给用完日期', () => {
  // 3.5 天用了 70 GB → 每天 20 GB，还剩 10 天 → 100 + 200
  const f = forecastTraffic({ ...base, windowBytes: 70 * GB })!;
  assert.equal(f.state, 'ok');
  assert.equal(f.perDay, 20 * GB);
  assert.equal(f.projected, 300 * GB);
  assert.equal(f.exhaustAt, 0);
  assert.equal(f.exhaustDay, '');
});

test('不够用：算出哪天用完', () => {
  // 每天 200 GB，剩 900 GB → 4.5 天后，即 8/28 零点
  const f = forecastTraffic({ ...base, windowBytes: 700 * GB })!;
  assert.equal(f.state, 'over');
  assert.equal(f.exhaustAt, NOW + 4.5 * DAY);
  assert.equal(f.exhaustDay, '2026-08-28');
  assert.equal(f.projected, 2100 * GB);
});

test('已经超了就直说，数据再少也一样', () => {
  assert.equal(forecastTraffic({ ...base, used: 1000 * GB })!.state, 'exceeded');
  assert.equal(
    forecastTraffic({ ...base, used: 1200 * GB, windowStart: NOW - 3600_000 })!.state,
    'exceeded',
  );
});

test('数据不足一天不下结论，哪怕这几小时跑得飞快', () => {
  const f = forecastTraffic({ ...base, windowStart: NOW - 6 * 3600_000, windowBytes: 500 * GB })!;
  assert.equal(f.state, 'insufficient');
  assert.equal(f.exhaustAt, 0);
});

test('刚重置的周期沿用上个周期末的速度，不会因为"本周期才几小时"而失真', () => {
  const f = forecastTraffic({
    ...base,
    used: 5 * GB,
    cycleEnd: NOW + 29.8 * DAY,
    windowBytes: 350 * GB,
  })!;
  // 每天 100 GB，1000 GB 撑不过 30 天
  assert.equal(f.state, 'over');
  assert.equal(f.perDay, 100 * GB);
});

test('最近没有流量：够用，不产生除零', () => {
  const f = forecastTraffic({ ...base, windowBytes: 0 })!;
  assert.equal(f.state, 'ok');
  assert.equal(f.projected, base.used);
});

test('某天零点对应的时刻：带偏移、半小时时区、夏令时当天', () => {
  assert.equal(dayStartIn('UTC', '2026-08-23'), Date.UTC(2026, 7, 23));
  assert.equal(dayStartIn('Asia/Shanghai', '2026-08-23'), Date.UTC(2026, 7, 22, 16));
  assert.equal(dayStartIn('Asia/Kolkata', '2026-08-23'), Date.UTC(2026, 7, 22, 18, 30));
  // 纽约 2026-03-08 凌晨两点拨快，零点还在冬令时（UTC-5），次日零点已是夏令时（UTC-4）
  assert.equal(dayStartIn('America/New_York', '2026-03-08'), Date.UTC(2026, 2, 8, 5));
  assert.equal(dayStartIn('America/New_York', '2026-03-09'), Date.UTC(2026, 2, 9, 4));
  // 柏林 2026-10-25 拨慢
  assert.equal(dayStartIn('Europe/Berlin', '2026-10-25'), Date.UTC(2026, 9, 24, 22));
  assert.equal(dayStartIn('Europe/Berlin', '2026-10-26'), Date.UTC(2026, 9, 25, 23));
});

// —— 接上真实的库：窗口取哪几天、时区和计费方向有没有带到位 ——

let dir: string;
let db: import('node:sqlite').DatabaseSync;
let store: typeof import('./store.js');
let settings: typeof import('./settings.js');

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sonar-forecast-'));
  process.env.SONAR_DB = join(dir, 'test.db');
  db = (await import('./db.js')).db;
  store = await import('./store.js');
  settings = await import('./settings.js');
  mock.timers.enable({ apis: ['Date'], now: NOW });

  const ins = db.prepare(
    `INSERT INTO nodes (id, name, hostname, ip, traffic_quota, billing_day, created_at, last_seen, source)
     VALUES (?, ?, 'h', '1.2.3.4', ?, 28, ?, 0, 'agent')`,
  );
  ins.run('old', '老机器', 1000 * GB, 0);
  ins.run('new', '新机器', 1000 * GB, NOW - 5 * 3600_000);
  const day = db.prepare('INSERT INTO daily_traffic (node_id, day, rx, tx) VALUES (?,?,?,?)');
  // 8/19 那天的大流量在窗口之外，不该影响速度
  day.run('old', '2026-08-19', 300 * GB, 300 * GB);
  for (const d of ['2026-08-20', '2026-08-21', '2026-08-22']) day.run('old', d, 10 * GB, 30 * GB);
  day.run('old', '2026-08-23', 5 * GB, 15 * GB);
  day.run('new', '2026-08-23', 100 * GB, 100 * GB);
});

after(() => {
  mock.timers.reset();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('窗口是近三个完整天加今天已过去的部分', () => {
  // 3 天 × 40 GB + 半天 20 GB = 140 GB / 3.5 天
  const f = store.getNodeState('old')!.forecast!;
  assert.equal(f.perDay, 40 * GB);
  // 已用 740 GB，剩 260 GB，每天 40 GB → 6.5 天；而周期 4.5 天后就重置
  assert.equal(f.state, 'ok');
  assert.equal(f.projected, 740 * GB + 4.5 * 40 * GB);
});

test('刚装上几小时的机器说数据不足，不拿三天去摊', () => {
  assert.equal(store.getNodeState('new')!.forecast!.state, 'insufficient');
});

test('只计出站时，速度和已用量用同一个口径', () => {
  settings.updateSettings({ trafficDirection: 'tx' });
  const f = store.getNodeState('old')!.forecast!;
  assert.equal(f.perDay, 30 * GB);
  assert.equal(f.projected, (300 + 90 + 15) * GB + 4.5 * 30 * GB);
  settings.updateSettings({ trafficDirection: 'both' });
});
