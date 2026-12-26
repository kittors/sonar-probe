/**
 * 历史指标的降采样。
 *
 * 原始采样三秒一条，一台机器一天近三万行，只留得起一天多一点。而"上周这个时候是不是也这样"
 * "这个月内存是不是在慢慢涨"要看的是几周的趋势 —— 那种尺度上三秒的精度没有任何意义。
 *
 * 所以存两级：
 *
 *   5 分钟 —— 从原始采样算，供 7 天曲线
 *   1 小时 —— 从 5 分钟的算，供 30 天曲线，默认留两年
 *
 * 每个桶同时存均值和峰值。只存均值的话，一次打满十分钟的 CPU 会被一小时的平均抹成
 * 一个不起眼的小坡，而那往往正是要找的东西。
 *
 * 为什么能增量算而不用担心迟到的数据：metrics.ts 是**服务端收到时**的时刻，不是采集端的时钟，
 * 一个桶过去之后就再也不会有新行落进去。
 */

import { db } from './db.js';
import type { MetricPoint } from './types.js';

const MINUTE = 60_000;
export const FINE_MS = 5 * MINUTE;
export const COARSE_MS = 60 * MINUTE;
/** 桶结束之后再等一小会儿才收，避开正好卡在边界上的那次写入 */
const SETTLE_MS = 10_000;

/** 均值列：按样本数加权。 */
const AVG_COLS = ['cpu', 'load1', 'load5', 'load15', 'temp_c'] as const;
/** 均值列，取整存（字节、个数）。 */
const AVG_INT_COLS = [
  'mem_used', 'swap_used', 'disk_used', 'net_rx', 'net_tx',
  'tcp_conns', 'udp_conns', 'processes', 'disk_read', 'disk_write',
] as const;
/** 额外记峰值的列。磁盘占用、连接数这类变化慢的，均值就够了。 */
const PEAK_COLS = ['cpu', 'load1', 'mem_used', 'net_rx', 'net_tx', 'disk_read', 'disk_write'] as const;

/**
 * 加权聚合：每个目标列对应的表达式，顺序和 TARGET_COLS 一致。
 *
 * n 是每行代表的样本数：原始采样是 1，5 分钟桶是它自己的 samples。
 * 必须加权 —— 机器中途掉线过的那个 5 分钟桶只有十几个样本，和满的桶同等对待会把曲线带偏。
 */
const AGG: ReadonlyArray<{ col: string; expr: string }> = [
  ...AVG_COLS.map((c) => ({
    col: c,
    expr:
      c === 'temp_c'
        ? // 虚拟机读不到温度，这一列可能是 NULL，分母只能数有值的那些行
          'SUM(temp_c * n) / SUM(CASE WHEN temp_c IS NULL THEN NULL ELSE n END)'
        : `SUM(${c} * n) / SUM(n)`,
  })),
  // 先转成浮点再乘：磁盘字节数乘上样本数再累加，整数会有溢出的余地
  ...AVG_INT_COLS.map((c) => ({
    col: c,
    expr: `CAST(ROUND(SUM(${c} * 1.0 * n) / SUM(n)) AS INTEGER)`,
  })),
  ...PEAK_COLS.map((c) => ({ col: `${c}_max`, expr: `MAX(${c}_max)` })),
];

const TARGET_COLS = AGG.map((a) => a.col).join(', ');
const AGG_EXPRS = AGG.map((a) => a.expr).join(', ');
const AGG_ALIASED = AGG.map((a) => `${a.expr} AS ${a.col}`).join(', ');

const RAW_AS_SOURCE = [
  '1 AS n',
  ...AVG_COLS,
  ...AVG_INT_COLS,
  ...PEAK_COLS.map((c) => `${c} AS ${c}_max`),
].join(', ');

const ROLLUP_AS_SOURCE = ['samples AS n', TARGET_COLS].join(', ');

/** 收到了哪个时刻（不含）。0 = 还没收过。 */
function watermark(resMs: number): number {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(`rollup_until_${resMs}`) as
    | { value: string }
    | undefined;
  return row ? Number(row.value) || 0 : 0;
}

function setWatermark(resMs: number, until: number): void {
  db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)').run(
    `rollup_until_${resMs}`,
    String(until),
  );
}

const floorTo = (ts: number, step: number) => Math.floor(ts / step) * step;

/**
 * 把已经结束的桶收进降采样表。幂等：同一段重跑一遍得到同样的结果。
 *
 * 面板停机几天再起来也不会漏 —— 从水位接着收，不是只看最近几分钟。
 */
export function rollupMetrics(now = Date.now()): void {
  const fineTo = floorTo(now - SETTLE_MS, FINE_MS);
  let fineFrom = watermark(FINE_MS);
  if (fineFrom === 0) {
    const first = db.prepare('SELECT MIN(ts) AS ts FROM metrics').get() as { ts: number | null };
    // 一条采样都没有，没什么可收的，水位也先不立
    if (first.ts == null) return;
    fineFrom = floorTo(first.ts, FINE_MS);
  }

  db.exec('BEGIN');
  try {
    if (fineTo > fineFrom) {
      db.prepare(
        `INSERT OR REPLACE INTO metrics_rollup (node_id, res, ts, samples, ${TARGET_COLS})
         SELECT node_id, ${FINE_MS}, (ts / ${FINE_MS}) * ${FINE_MS} AS bucket, SUM(n), ${AGG_EXPRS}
         FROM (SELECT node_id, ts, ${RAW_AS_SOURCE} FROM metrics WHERE ts >= ? AND ts < ?)
         GROUP BY node_id, bucket`,
      ).run(fineFrom, fineTo);
      setWatermark(FINE_MS, fineTo);
    }

    // 小时桶只认"它的 12 个 5 分钟桶都收完了"的那些
    const coarseTo = floorTo(Math.max(fineTo, fineFrom), COARSE_MS);
    const coarseFrom = watermark(COARSE_MS) || floorTo(fineFrom, COARSE_MS);
    if (coarseTo > coarseFrom) {
      rollupCoarse(coarseFrom, coarseTo);
      setWatermark(COARSE_MS, coarseTo);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function rollupCoarse(from: number, to: number): void {
  db.prepare(
    `INSERT OR REPLACE INTO metrics_rollup (node_id, res, ts, samples, ${TARGET_COLS})
     SELECT node_id, ${COARSE_MS}, (ts / ${COARSE_MS}) * ${COARSE_MS} AS bucket, SUM(n), ${AGG_EXPRS}
     FROM (SELECT node_id, ts, ${ROLLUP_AS_SOURCE} FROM metrics_rollup
           WHERE res = ${FINE_MS} AND ts >= ? AND ts < ?)
     GROUP BY node_id, bucket`,
  ).run(from, to);
}

/**
 * 把现有的 5 分钟桶全部重新聚合成小时桶。只给演示数据用：
 * 它直接写了 30 天的 5 分钟桶，绕过了按水位增量收的那条路。
 */
export function rebuildCoarse(): void {
  rollupCoarse(0, Number.MAX_SAFE_INTEGER);
}

export interface Retention {
  /** 原始采样，小时 */
  rawHours: number;
  /** 5 分钟桶，天 */
  fineDays: number;
  /** 1 小时桶，天；0 = 永久 */
  coarseDays: number;
}

/**
 * 每分钟一次：先收再清。
 *
 * 清理原始采样的边界不会越过水位 —— 降采样哪怕连着失败一整天，
 * 没收进去的那些行也还在。反过来写，一次静默的失败就是一段永远补不回来的空白。
 */
export function maintainHistory(retention: Retention, now = Date.now()): void {
  let failure: unknown;
  try {
    rollupMetrics(now);
  } catch (err) {
    failure = err;
  }

  const rolledUntil = watermark(FINE_MS);
  const rawCutoff = Math.min(now - retention.rawHours * COARSE_MS, rolledUntil);
  if (rawCutoff > 0) db.prepare('DELETE FROM metrics WHERE ts < ?').run(rawCutoff);

  const day = 24 * COARSE_MS;
  const fineCutoff = Math.min(now - retention.fineDays * day, watermark(COARSE_MS));
  if (fineCutoff > 0) {
    db.prepare('DELETE FROM metrics_rollup WHERE res = ? AND ts < ?').run(FINE_MS, fineCutoff);
  }
  if (retention.coarseDays > 0) {
    db.prepare('DELETE FROM metrics_rollup WHERE res = ? AND ts < ?').run(
      COARSE_MS,
      now - retention.coarseDays * day,
    );
  }

  if (failure) throw failure;
}

/** 长区间曲线的取法：从哪一级读、合并成多宽的点。 */
export const LONG_RANGES = {
  // 5 分钟的点画 7 天有两千多个，屏幕上分不开，合成 15 分钟
  '7d': { spanMs: 7 * 24 * COARSE_MS, res: FINE_MS, stepMs: 15 * MINUTE },
  '30d': { spanMs: 30 * 24 * COARSE_MS, res: COARSE_MS, stepMs: COARSE_MS },
} as const;

export type LongRange = keyof typeof LONG_RANGES;

export function isLongRange(v: string | undefined): v is LongRange {
  return v != null && Object.hasOwn(LONG_RANGES, v);
}

/**
 * 长区间曲线。
 *
 * 还没收进降采样表的最近那一段直接从原始采样现算，两边拼在一起再按步长聚合 ——
 * 否则 30 天曲线的右端永远停在上一个整点，和页面上方的实时读数对不上。
 */
export function getLongHistory(nodeId: string, range: LongRange, now = Date.now()): MetricPoint[] {
  const { spanMs, res, stepMs } = LONG_RANGES[range];
  // 起点对齐到桶边界，第一个点才不是半截的
  const since = floorTo(now - spanMs, stepMs);
  const until = Math.max(watermark(res), since);

  const rows = db
    .prepare(
      `SELECT (ts / ${stepMs}) * ${stepMs} AS bucket, SUM(n) AS samples, ${AGG_ALIASED}
       FROM (
         SELECT ts, ${ROLLUP_AS_SOURCE} FROM metrics_rollup
          WHERE node_id = ? AND res = ? AND ts >= ? AND ts < ?
         UNION ALL
         SELECT ts, ${RAW_AS_SOURCE} FROM metrics WHERE node_id = ? AND ts >= ?
       )
       GROUP BY bucket ORDER BY bucket ASC`,
    )
    .all(nodeId, res, since, until, nodeId, until) as Array<Record<string, number | null>>;

  return rows.map((r) => {
    const n = (k: string) => Number(r[k] ?? 0);
    return {
      nodeId,
      ts: n('bucket'),
      cpu: round2(n('cpu')),
      memUsed: n('mem_used'),
      swapUsed: n('swap_used'),
      diskUsed: n('disk_used'),
      load1: round2(n('load1')),
      load5: round2(n('load5')),
      load15: round2(n('load15')),
      netRx: n('net_rx'),
      netTx: n('net_tx'),
      tcpConns: n('tcp_conns'),
      udpConns: n('udp_conns'),
      processes: n('processes'),
      tempC: r.temp_c == null ? null : round2(Number(r.temp_c)),
      diskRead: n('disk_read'),
      diskWrite: n('disk_write'),
      peak: {
        cpu: round2(n('cpu_max')),
        load1: round2(n('load1_max')),
        memUsed: n('mem_used_max'),
        netRx: n('net_rx_max'),
        netTx: n('net_tx_max'),
        diskRead: n('disk_read_max'),
        diskWrite: n('disk_write_max'),
      },
    };
  });
}

const round2 = (v: number) => Math.round(v * 100) / 100;
