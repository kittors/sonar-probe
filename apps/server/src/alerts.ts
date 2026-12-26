/**
 * 告警：什么时候该叫人，什么时候不该。
 *
 * 判定本身都很简单，难的是别把人叫烦 —— 一个每天响二十次的告警，第三天就会被静音，
 * 等于没有。所以每件事都有一行状态（alert_states），分成两类对待：
 *
 *   会好的（离线、磁盘、丢包、网址打不开）：开始时说一次，好了再说一次。反复发作时两次之间至少隔一个
 *     冷却时间；冷却期内自己好了的就当没发生过。没通知过"坏了"的，也不会冒出一句"好了"。
 *
 *   只会往前走的（配额、预测、到期、证书、流量规则）：同一个周期里每一档只说一次，
 *     跨过下一档才再开口。它们不会"恢复"，只会换周期，所以不发恢复通知。
 *
 * 状态落库，面板重启不会把正在持续的告警重推一轮。
 */

import { db } from './db.js';
import { enqueueNotes, type AlertNote } from './notify.js';
import { lossWindows, siteStates } from './probes.js';
import { dayKeyIn, getSettings, stampIn, type Settings } from './settings.js';
import { listNodeStates, logEvent } from './store.js';
import { evaluateTrafficRules, markFired } from './traffic-rules.js';
import type { EventLog, NodeState } from './types.js';

const MINUTE = 60_000;
const DAY = 86_400_000;

/** 磁盘要回落到告警线以下这么多个百分点才算恢复。在线上来回晃的磁盘不该一直响 */
const DISK_RELEASE_GAP = 5;
/** 预计用量超过配额这么多才告警。刚好擦线的预测，明天可能就翻过来了 */
const FORECAST_MARGIN = 1.05;
/** 证书还剩这么多天时各提醒一次。自动续期一般在到期前 30 天就跑了，剩 14 天还没换多半是坏了 */
const CERT_TIERS = [1, 3, 7, 14];
/** 结束了的状态留多久。只为周期内去重，久了没有用 */
const KEEP_INACTIVE_MS = 90 * DAY;

export type AlertKind =
  | 'offline' | 'disk' | 'quota' | 'forecast' | 'expiry' | 'rule' | 'site' | 'cert' | 'loss';

/** 会恢复的那几类 */
const RECOVERABLE = new Set<string>(['offline', 'disk', 'site', 'loss']);

interface Condition {
  /** 什么事 + 哪台机器（或哪个网址）+ 哪个周期。换了周期就是另一件事 */
  key: string;
  kind: AlertKind;
  level: 'warn' | 'error';
  /** 网址不属于哪台机器，这两项就是空的 */
  nodeId: string;
  nodeName: string;
  /** 探测目标的名字。只有探测类告警才有 */
  target?: string;
  message: string;
  since: number;
  /** 严重程度，跨到更高一档才会再次提醒。会恢复的那几类恒为 1 */
  rank: number;
  ruleId?: string;
}

interface StateRow {
  key: string;
  node_id: string;
  kind: string;
  active: number;
  since: number;
  notified: number;
  rank: number;
  last_notified: number;
}

// ————————————————————————————————————————————————————————
// 措辞
// ————————————————————————————————————————————————————————

/** 和前端 format.ts 的 bytes 同一套进制和有效数字：推送里写 1.64 TB，页面上就得也是 1.64 TB */
function bytes(n: number, s: Settings): string {
  const units =
    s.byteBase === 1024 && s.binaryUnitLabels
      ? ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
      : ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = Math.max(0, n);
  let i = 0;
  while (v >= s.byteBase && i < units.length - 1) {
    v /= s.byteBase;
    i++;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
}

function duration(ms: number): string {
  const m = Math.max(1, Math.round(ms / MINUTE));
  if (m < 60) return `${m} 分钟`;
  if (m < 1440) {
    const h = Math.floor(m / 60);
    return m % 60 ? `${h} 小时 ${m % 60} 分钟` : `${h} 小时`;
  }
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return h ? `${d} 天 ${h} 小时` : `${d} 天`;
}

/** 向下取整：99.6% 写成 100% 会让人以为已经用完了 */
const percent = (part: number, whole: number) => Math.floor((part / whole) * 100);

const monthDay = (day: string) => day.slice(5);

function diskPercent(node: NodeState): number {
  return node.metric && node.diskTotal > 0 ? (node.metric.diskUsed / node.diskTotal) * 100 : 0;
}

// ————————————————————————————————————————————————————————
// 判定
// ————————————————————————————————————————————————————————

/** 面板自己是什么时候起来的 */
const BOOT_AT = Date.now();

/** 恢复时怎么说。since 是这一次从什么时候开始的 */
interface Clear {
  nodeId: string;
  nodeName: string;
  target?: string;
  message: (since: number) => string;
}

interface Assessment {
  conditions: Condition[];
  /** 说不准的：既不算发生也不算恢复，原来是什么样就保持什么样 */
  hold: Set<string>;
  /**
   * 确认过没事的。只有在这里的才会发恢复通知 ——
   * 关掉了这类告警、机器或探测目标已经删了，都不会出现在这里，于是静静收尾，
   * 不会冒出一句"恢复了"。
   */
  clear: Map<string, Clear>;
}

function assess(nodes: NodeState[], s: Settings, now: number, bootAt: number): Assessment {
  const conditions: Condition[] = [];
  const hold = new Set<string>();
  const clear = new Map<string, Clear>();

  for (const node of nodes) {
    const who = { nodeId: node.id, nodeName: node.name };
    const silent = now - node.lastSeen;
    const limit = s.alertOfflineMinutes * MINUTE;

    if (s.alertOffline && node.lastSeen > 0) {
      const key = `offline:${node.id}`;
      /*
       * 面板停机期间谁也没法上报。刚起来就按"最后上报时间"判，升级一次面板
       * 就会把所有机器都报成离线。所以要等面板自己也起来够久；这段时间里
       * 说不准的一律维持原状，免得把真离线的那台误报成恢复。
       */
      if (silent < limit) {
        clear.set(key, {
          ...who,
          message: (since) => `${node.name} 恢复在线，离线了 ${duration(now - since)}`,
        });
      } else if (now - bootAt < limit) hold.add(key);
      else {
        conditions.push({
          ...who,
          key,
          kind: 'offline',
          level: 'error',
          message: `${node.name} 已离线 ${duration(silent)}，最后一次上报 ${stampIn(s.timezone, node.lastSeen)}`,
          since: node.lastSeen,
          rank: 1,
        });
      }
    }

    if (s.alertDisk) {
      const key = `disk:${node.id}`;
      const used = diskPercent(node);
      // 机器不上报了，磁盘数字就是旧的，拿它判恢复或告警都不对
      if (silent > s.offlineAfterSeconds * 1000 || !node.metric) hold.add(key);
      else if (used > s.diskWarnPercent) {
        conditions.push({
          ...who,
          key,
          kind: 'disk',
          level: 'warn',
          message: `${node.name} 磁盘已用 ${Math.floor(used)}%（${bytes(node.metric.diskUsed, s)} / ${bytes(node.diskTotal, s)}）`,
          since: now,
          rank: 1,
        });
      } else if (used > s.diskWarnPercent - DISK_RELEASE_GAP) hold.add(key);
      else clear.set(key, { ...who, message: () => `${node.name} 磁盘回落到 ${Math.floor(used)}%` });
    }

    const quota = node.trafficQuota;
    if (s.alertQuota && quota > 0) {
      const p = percent(node.trafficUsed, quota);
      const tier = [100, 95, s.quotaWarnPercent].find((t) => t >= s.quotaWarnPercent && p >= t);
      if (tier) {
        const numbers = `${bytes(node.trafficUsed, s)} / ${bytes(quota, s)}`;
        conditions.push({
          ...who,
          // 带上配额：换了套餐，用到 80% 就是另一回事了，该重新提醒
          key: `quota:${node.id}:${node.cycleStart}:${quota}`,
          kind: 'quota',
          level: tier >= 100 ? 'error' : 'warn',
          message:
            tier >= 100
              ? `${node.name} 本周期流量已超出配额（${numbers}，${p}%），${monthDay(node.cycleEnd)} 重置`
              : `${node.name} 本周期流量已用 ${p}%（${numbers}），${monthDay(node.cycleEnd)} 重置`,
          since: now,
          rank: tier,
        });
      }
    }

    const f = node.forecast;
    if (s.alertForecast && f?.state === 'over' && f.projected >= quota * FORECAST_MARGIN) {
      conditions.push({
        ...who,
        key: `forecast:${node.id}:${node.cycleStart}:${quota}`,
        kind: 'forecast',
        level: 'warn',
        message:
          `${node.name} 按近几天每天 ${bytes(f.perDay, s)} 的速度，配额预计 ${monthDay(f.exhaustDay)} 用完，` +
          `而 ${monthDay(node.cycleEnd)} 才重置`,
        since: now,
        rank: 1,
      });
    }

    if (s.alertExpiry && node.expireAt > 0) {
      const days = Math.ceil((node.expireAt - now) / DAY);
      const expired = node.expireAt <= now;
      const tier = [1, 3, s.expiryWarnDays].find((t) => t <= s.expiryWarnDays && days <= t);
      if (expired || tier) {
        const day = monthDay(dayKeyIn(s.timezone, node.expireAt));
        conditions.push({
          ...who,
          // 续费会改到期日，自然变成新的一件事
          key: `expiry:${node.id}:${node.expireAt}`,
          kind: 'expiry',
          level: expired ? 'error' : 'warn',
          message: expired ? `${node.name} 已于 ${day} 到期` : `${node.name} 还有 ${days} 天到期（${day}）`,
          since: now,
          // 越近越大。到期提醒天数最多 365
          rank: expired ? 1000 : 1000 - tier!,
        });
      }
    }
  }

  for (const b of evaluateTrafficRules(nodes)) {
    const { rule } = b;
    const span = rule.scope === 'day' ? '今日' : rule.compare === 'quota' ? '本周期' : '本月';
    const target =
      rule.compare === 'quota' ? `达到配额的 ${rule.threshold}%` : `超过设定的 ${bytes(b.limit, s)}`;
    const note = rule.note ? `，备注：${rule.note.slice(0, 60)}` : '';
    conditions.push({
      key: `rule:${rule.id}:${b.nodeId}:${b.period}`,
      kind: 'rule',
      level: 'warn',
      nodeId: b.nodeId,
      nodeName: b.nodeName,
      message: `${b.nodeName} ${span}流量${target}（已用 ${bytes(b.used, s)}）${note}`,
      since: now,
      rank: 1,
      ruleId: rule.id,
    });
  }

  assessSites(s, now, conditions, hold, clear);
  if (s.alertLoss) assessLoss(nodes, s, now, conditions, hold, clear);

  return { conditions, hold, clear };
}

/** 网址：打不开与恢复、证书到期 */
function assessSites(
  s: Settings,
  now: number,
  conditions: Condition[],
  hold: Set<string>,
  clear: Map<string, Clear>,
): void {
  if (!s.alertSite && !s.alertCert) return;
  const nowhere = { nodeId: '', nodeName: '' };

  for (const site of siteStates()) {
    if (s.alertSite) {
      const key = `site:${site.id}`;
      if (site.state === 'up') {
        clear.set(key, {
          ...nowhere,
          target: site.name,
          message: (since) => `${site.name} 恢复访问，中断了 ${duration(site.checkedAt - since)}`,
        });
      } else if (site.state === 'down') {
        conditions.push({
          ...nowhere,
          target: site.name,
          key,
          kind: 'site',
          level: 'error',
          message: `${site.name} 打不开：${site.error}，从 ${stampIn(s.timezone, site.downSince)} 开始`,
          since: site.downSince,
          rank: 1,
        });
      } else hold.add(key);
    }

    if (s.alertCert && site.certExpiresAt > 0) {
      const days = Math.ceil((site.certExpiresAt - now) / DAY);
      const expired = site.certExpiresAt <= now;
      const tier = CERT_TIERS.find((t) => days <= t);
      if (expired || tier) {
        const day = monthDay(dayKeyIn(s.timezone, site.certExpiresAt));
        conditions.push({
          ...nowhere,
          target: site.name,
          // 换了新证书到期日就变了，自然是新的一件事
          key: `cert:${site.id}:${site.certExpiresAt}`,
          kind: 'cert',
          level: expired || days <= 3 ? 'error' : 'warn',
          message: expired
            ? `${site.name} 的证书已于 ${day} 过期`
            : `${site.name} 的证书还有 ${days} 天过期（${day}）`,
          since: now,
          rank: expired ? 1000 : 1000 - tier!,
        });
      }
    }
  }
}

/** 机器到探测目标的丢包 */
function assessLoss(
  nodes: NodeState[],
  s: Settings,
  now: number,
  conditions: Condition[],
  hold: Set<string>,
  clear: Map<string, Clear>,
): void {
  const nodeOf = new Map(nodes.map((n) => [n.id, n]));
  for (const w of lossWindows([...nodeOf.keys()], now)) {
    const node = nodeOf.get(w.nodeId)!;
    const key = `loss:${w.target.id}:${node.id}`;
    const who = { nodeId: node.id, nodeName: node.name, target: w.target.name };
    // 刚加上的目标、刚起来的机器、已经失联的机器，手里的轮数都不够下结论
    if (w.rounds < w.needed) {
      hold.add(key);
      continue;
    }
    const minutes = Math.round(w.windowMs / MINUTE);
    /*
     * 合计超线还不够，得有过半的轮次都在丢。
     * 只看合计的话，一轮没通就占了五分之一，抖一下就会响；要抓的是"一直在丢"。
     */
    if (w.loss >= s.lossWarnPercent && w.lossyRounds * 2 > w.rounds) {
      const all = w.loss >= 100;
      const why = all && w.reason ? `（${w.reason}）` : '';
      conditions.push({
        ...who,
        key,
        kind: 'loss',
        level: all ? 'error' : 'warn',
        message: all
          ? `${node.name} 到「${w.target.name}」已经 ${minutes} 分钟不通${why}`
          : `${node.name} 到「${w.target.name}」近 ${minutes} 分钟丢包 ${Math.floor(w.loss)}%`,
        since: now - w.windowMs,
        rank: 1,
      });
    } else if (w.loss < s.lossWarnPercent / 2) {
      clear.set(key, {
        ...who,
        message: () => `${node.name} 到「${w.target.name}」恢复正常，近 ${minutes} 分钟丢包 ${Math.floor(w.loss)}%`,
      });
    } else hold.add(key);
  }
}

const toNote = (c: Condition, status: AlertNote['status'], ts: number): AlertNote => ({
  kind: c.kind,
  level: c.level,
  status,
  nodeId: c.nodeId,
  nodeName: c.nodeName,
  ...(c.target ? { target: c.target } : {}),
  message: c.message,
  ts,
});

/** 最要紧的排前面：几条合成一条推送之后，手机通知栏里只看得到开头 */
const SEVERITY = { error: 0, warn: 1, info: 2 } as const;
const bySeverity = (a: AlertNote, b: AlertNote) => SEVERITY[a.level] - SEVERITY[b.level];

export interface CycleOptions {
  now?: number;
  bootAt?: number;
}

/**
 * 跑一轮：对照状态表，得出这一轮要说的话，写进事件流和发件箱。
 *
 * 状态和发件箱在同一个事务里提交 —— 只提交了前者就崩溃的话，这条告警
 * 会被记成"已经说过了"，然后永远没人听见。
 */
export function runAlertCycle(opts: CycleOptions = {}): EventLog[] {
  const now = opts.now ?? Date.now();
  const s = getSettings();
  const { conditions, hold, clear } = assess(listNodeStates(), s, now, opts.bootAt ?? BOOT_AT);

  const states = new Map(
    (db.prepare('SELECT * FROM alert_states').all() as unknown as StateRow[]).map((r) => [r.key, r]),
  );
  const seen = new Set<string>();
  const notes: AlertNote[] = [];
  const events: EventLog[] = [];

  db.exec('BEGIN');
  try {
    const save = db.prepare(`
      INSERT INTO alert_states (key,node_id,kind,active,since,notified,rank,last_notified,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET
        active=excluded.active, since=excluded.since, notified=excluded.notified,
        rank=excluded.rank, last_notified=excluded.last_notified, updated_at=excluded.updated_at
    `);

    for (const c of conditions) {
      seen.add(c.key);
      const prev = states.get(c.key);
      const wasActive = prev?.active === 1;
      const recoverable = RECOVERABLE.has(c.kind);

      const speak = recoverable
        ? !(wasActive && prev!.notified === 1) &&
          now - (prev?.last_notified ?? 0) >= s.alertCooldownMinutes * MINUTE
        : c.rank > (prev?.rank ?? 0);

      if (speak) {
        notes.push(toNote(c, 'firing', now));
        if (c.ruleId) markFired(c.ruleId);
      }
      if (speak || !wasActive) {
        const notified = speak ? 1 : recoverable ? 0 : (prev?.notified ?? 0);
        save.run(
          c.key,
          c.nodeId,
          c.kind,
          1,
          wasActive ? prev!.since : c.since,
          notified,
          Math.max(c.rank, prev?.rank ?? 0),
          speak ? now : (prev?.last_notified ?? 0),
          now,
        );
      }
    }

    for (const row of states.values()) {
      if (row.active !== 1 || seen.has(row.key) || hold.has(row.key)) continue;
      const ok = clear.get(row.key);
      if (ok && row.notified === 1) {
        notes.push({
          kind: row.kind,
          level: 'info',
          status: 'resolved',
          nodeId: ok.nodeId,
          nodeName: ok.nodeName,
          ...(ok.target ? { target: ok.target } : {}),
          message: ok.message(row.since),
          ts: now,
        });
      }
      // 只往前走的那几类，"这个周期说过了"要一直记着；会恢复的则是下次重新算
      const told = RECOVERABLE.has(row.kind) ? 0 : row.notified;
      save.run(row.key, row.node_id, row.kind, 0, 0, told, row.rank, row.last_notified, now);
    }

    db.prepare('DELETE FROM alert_states WHERE active=0 AND updated_at < ?').run(now - KEEP_INACTIVE_MS);

    notes.sort(bySeverity);
    for (const n of notes) events.push(logEvent(n.nodeId || null, n.level, n.kind, n.message));
    enqueueNotes(notes);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return events;
}

/**
 * 此刻仍然成立、并且已经提醒过的告警。
 *
 * 新配好的渠道要补发这一份：机器在配渠道之前就已经离线的话，它的"开始"早就过去了，
 * 不补就永远不会从这个渠道听说。
 */
export function ongoingAlerts(opts: CycleOptions = {}): AlertNote[] {
  const now = opts.now ?? Date.now();
  const { conditions } = assess(listNodeStates(), getSettings(), now, opts.bootAt ?? BOOT_AT);
  const told = new Set(
    (
      db.prepare('SELECT key FROM alert_states WHERE active=1 AND notified=1').all() as Array<{ key: string }>
    ).map((r) => r.key),
  );
  return conditions
    .filter((c) => told.has(c.key))
    .map((c) => toNote(c, 'ongoing', now))
    .sort(bySeverity);
}
