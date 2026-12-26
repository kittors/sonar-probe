import { randomUUID } from 'node:crypto';
import { db } from './db.js';
import { dayKeyIn, getSettings, monthKeyIn, trafficTotal } from './settings.js';
import { listNodeStates } from './store.js';
import type { NodeState } from './types.js';

/**
 * 流量阈值
 *
 * 管理员设定"某台机器某个周期内用超多少就告警"。支持两种表达方式：
 *
 *   absolute — 绝对量，比如"这台机器本月超过 3 TB 就提醒我"
 *   quota    — 配额百分比，比如"用到套餐流量的 80% 就提醒我"
 *
 * 第二种更实用：机器换套餐时不用回来改阈值。
 */

export type RuleScope = 'day' | 'month';
export type RuleCompare = 'absolute' | 'quota';

export interface TrafficRule {
  id: string;
  /** 空字符串表示对所有机器生效 */
  nodeId: string;
  scope: RuleScope;
  /** absolute 时是字节数；quota 时是百分比 0-100 */
  threshold: number;
  compare: RuleCompare;
  enabled: boolean;
  note: string;
  createdBy: string;
  createdAt: number;
  lastFired: number;
  fireCount: number;
}

function rowToRule(r: Record<string, unknown>): TrafficRule {
  return {
    id: r.id as string,
    nodeId: r.node_id as string,
    scope: r.scope as RuleScope,
    threshold: r.threshold as number,
    compare: r.compare as RuleCompare,
    enabled: Number(r.enabled) === 1,
    note: r.note as string,
    createdBy: r.created_by as string,
    createdAt: r.created_at as number,
    lastFired: r.last_fired as number,
    fireCount: r.fire_count as number,
  };
}

export function listTrafficRules(nodeId?: string): TrafficRule[] {
  const rows = nodeId
    ? db
        .prepare("SELECT * FROM traffic_rules WHERE node_id IN (?, '') ORDER BY created_at DESC")
        .all(nodeId)
    : db.prepare('SELECT * FROM traffic_rules ORDER BY created_at DESC').all();
  return (rows as Array<Record<string, unknown>>).map(rowToRule);
}

export function createTrafficRule(input: {
  nodeId: string;
  scope: RuleScope;
  threshold: number;
  compare: RuleCompare;
  note: string;
  createdBy: string;
}): TrafficRule {
  const rule: TrafficRule = {
    id: randomUUID(),
    nodeId: input.nodeId,
    scope: input.scope,
    threshold: input.threshold,
    compare: input.compare,
    enabled: true,
    note: input.note,
    createdBy: input.createdBy,
    createdAt: Date.now(),
    lastFired: 0,
    fireCount: 0,
  };
  db.prepare(`
    INSERT INTO traffic_rules (id,node_id,scope,threshold,compare,enabled,note,created_by,created_at,last_fired,fire_count)
    VALUES (?,?,?,?,?,1,?,?,?,0,0)
  `).run(
    rule.id, rule.nodeId, rule.scope, rule.threshold, rule.compare,
    rule.note, rule.createdBy, rule.createdAt,
  );
  return rule;
}

export function setTrafficRuleEnabled(id: string, enabled: boolean): TrafficRule | null {
  db.prepare('UPDATE traffic_rules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
  const r = db.prepare('SELECT * FROM traffic_rules WHERE id=?').get(id) as
    | Record<string, unknown>
    | undefined;
  return r ? rowToRule(r) : null;
}

export function deleteTrafficRule(id: string): boolean {
  const res = db.prepare('DELETE FROM traffic_rules WHERE id = ?').run(id);
  return Number(res.changes ?? 0) > 0;
}

// ————————————————————————————————————————————————————————
// 用量与判定
// ————————————————————————————————————————————————————————

function dayKey(ts = Date.now()): string {
  return dayKeyIn(getSettings().timezone, ts);
}

function monthPrefix(ts = Date.now()): string {
  return monthKeyIn(getSettings().timezone, ts);
}

/**
 * 某台机器在指定周期内的用量。
 *
 * total 按面板设置的计费方向合并 —— 阈值判定必须和配额用同一个口径，
 * 否则"用到配额 80% 就提醒"里的 80% 指的是另一件事。
 * rx / tx 仍然分别返回，账本要拿它们分列展示。
 */
export function usageOf(nodeId: string, scope: RuleScope): { rx: number; tx: number; total: number } {
  const row =
    scope === 'day'
      ? (db
          .prepare('SELECT COALESCE(rx,0) AS rx, COALESCE(tx,0) AS tx FROM daily_traffic WHERE node_id=? AND day=?')
          .get(nodeId, dayKey()) as { rx: number; tx: number } | undefined)
      : (db
          .prepare(
            'SELECT COALESCE(SUM(rx),0) AS rx, COALESCE(SUM(tx),0) AS tx FROM daily_traffic WHERE node_id=? AND day LIKE ?',
          )
          .get(nodeId, `${monthPrefix()}%`) as { rx: number; tx: number });

  const rx = row?.rx ?? 0;
  const tx = row?.tx ?? 0;
  return { rx, tx, total: trafficTotal(rx, tx, getSettings().trafficDirection) };
}

export interface RuleBreach {
  rule: TrafficRule;
  nodeId: string;
  nodeName: string;
  used: number;
  limit: number;
  /** 属于哪个周期。同一条规则、同一台机器、同一个周期只提醒一次 */
  period: string;
}

/**
 * 检查所有规则，返回此刻越界的全部机器。
 *
 * 这里只回答"现在越界了吗"，不管提醒过没有 —— 去重在 alerts.ts，按
 * (规则, 机器, 周期) 记。以前是拿规则上唯一的 last_fired 去重，于是一条
 * 对全部机器生效的规则，A 机触发之后，同周期里 B 机再越界就一声不吭。
 */
export function evaluateTrafficRules(nodes: NodeState[] = listNodeStates()): RuleBreach[] {
  const breaches: RuleBreach[] = [];

  for (const rule of listTrafficRules()) {
    if (!rule.enabled) continue;
    for (const node of nodes) {
      if (rule.nodeId && node.id !== rule.nodeId) continue;
      // 没设配额的机器无从谈起百分比，跳过
      if (rule.compare === 'quota' && node.trafficQuota <= 0) continue;

      /*
       * 配额是按账单周期给的，所以"用到配额的 80%"要跟卡片上那条进度条同一个口径：
       * 从重置日算起，并计入人工校准。只有绝对量的月规则按自然月算。
       */
      const byCycle = rule.compare === 'quota' && rule.scope === 'month';
      const used = byCycle ? node.trafficUsed : usageOf(node.id, rule.scope).total;
      const limit =
        rule.compare === 'quota' ? (node.trafficQuota * rule.threshold) / 100 : rule.threshold;
      if (limit <= 0 || used < limit) continue;

      breaches.push({
        rule,
        nodeId: node.id,
        nodeName: node.name,
        used,
        limit,
        period: rule.scope === 'day' ? dayKey() : byCycle ? node.cycleStart : monthPrefix(),
      });
    }
  }

  return breaches;
}

export function markFired(ruleId: string): void {
  db.prepare('UPDATE traffic_rules SET last_fired = ?, fire_count = fire_count + 1 WHERE id = ?').run(
    Date.now(),
    ruleId,
  );
}

/**
 * 流量明细：每台机器在指定天数内的逐日用量 + 当期合计 + 配额占比。
 * 管理页的"详细记录流量消耗"用的就是它。
 */
export function trafficLedger(days = 30) {
  const { timezone, trafficDirection } = getSettings();
  const nodes = listNodeStates();
  const since = dayKeyIn(timezone, Date.now() - (days - 1) * 86_400_000);

  const rows = db
    .prepare(
      `SELECT node_id, day, rx, tx FROM daily_traffic WHERE day >= ? ORDER BY node_id, day ASC`,
    )
    .all(since) as Array<{ node_id: string; day: string; rx: number; tx: number }>;

  const byNode = new Map<string, Array<{ day: string; rx: number; tx: number }>>();
  for (const r of rows) {
    const list = byNode.get(r.node_id) ?? [];
    list.push({ day: r.day, rx: r.rx, tx: r.tx });
    byNode.set(r.node_id, list);
  }

  return nodes.map((n) => {
    const series = byNode.get(n.id) ?? [];
    const periodRx = series.reduce((a, d) => a + d.rx, 0);
    const periodTx = series.reduce((a, d) => a + d.tx, 0);
    // 合计、日均、峰值日全部按计费方向算，跟上面的 monthUsed 保持同一口径。
    // 一张表里"本月"按出站算而"30 天合计"按双向算，读表的人无从察觉
    const periodTotal = trafficTotal(periodRx, periodTx, trafficDirection);
    const month = usageOf(n.id, 'month');
    const today = usageOf(n.id, 'day');

    return {
      nodeId: n.id,
      nodeName: n.name,
      countryCode: n.countryCode,
      provider: n.provider,
      quota: n.trafficQuota,
      monthUsed: month.total,
      monthRx: month.rx,
      monthTx: month.tx,
      todayUsed: today.total,
      periodRx,
      periodTx,
      periodTotal,
      quotaPercent: n.trafficQuota > 0 ? (month.total / n.trafficQuota) * 100 : null,
      dailyAvg: series.length > 0 ? periodTotal / series.length : 0,
      peakDay: series.reduce(
        (best, d) => {
          const total = trafficTotal(d.rx, d.tx, trafficDirection);
          return total > best.total ? { day: d.day, total } : best;
        },
        { day: '', total: 0 },
      ),
      series,
    };
  });
}
