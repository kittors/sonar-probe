/**
 * 主动探测：线路的延迟和丢包，网址能不能打开。
 *
 * 分工按"从哪儿看"来：
 *
 *   tcp / icmp —— 由各台机器的采集端测。延迟和丢包只有从那台机器出发才有意义，
 *     面板自己去测，测的是面板所在机房的线路。
 *
 *   http —— 由面板测。一个网址活没活着跟从哪台机器看关系不大，
 *     让每台机器都去请求一遍只是给对方添负担。
 *
 * 任务搭采集端上报的响应捎回去，不开新端口。采集端只拿到"测什么地址"这几个字段，
 * 发几个包、等多久、最多测几个都写死在它自己那边 —— 面板就算被攻破，
 * 也没法拿这条通道让机器去打别人。
 */

import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { db, DEMO_PREFIX } from './db.js';
import { COARSE_MS, FINE_MS, type Retention } from './history.js';
import { checkSite, type SiteCheck } from './site-check.js';

const MINUTE = 60_000;
const DAY = 86_400_000;

// ————————————————————————————————————————————————————————
// 目标
// ————————————————————————————————————————————————————————

export type ProbeKind = 'tcp' | 'icmp' | 'http';

export interface ProbeTarget {
  id: string;
  name: string;
  kind: ProbeKind;
  /** tcp / icmp 用 */
  host: string;
  port: number;
  /** http 用 */
  url: string;
  allNodes: boolean;
  /** allNodes 为 false 时才有意义 */
  nodeIds: string[];
  intervalSeconds: number;
  enabled: boolean;
  createdAt: number;
}

export interface ProbeInput {
  name?: unknown;
  kind?: unknown;
  host?: unknown;
  port?: unknown;
  url?: unknown;
  allNodes?: unknown;
  nodeIds?: unknown;
  intervalSeconds?: unknown;
  enabled?: unknown;
}

export class ProbeError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** 采集端那边也有同样的上限。每个目标每轮五个包，再多就不是探测是压测了 */
export const MAX_TARGETS = 50;
export const INTERVALS = [30, 60, 120, 300] as const;
const DEFAULT_INTERVAL = 60;

/** 面板自己测的结果记在这个 node_id 下 */
const PANEL = '';

interface TargetRow {
  id: string;
  name: string;
  kind: ProbeKind;
  host: string;
  port: number;
  url: string;
  all_nodes: number;
  interval_seconds: number;
  enabled: number;
  created_at: number;
}

function toTarget(r: TargetRow, nodeIds: string[]): ProbeTarget {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    host: r.host,
    port: r.port,
    url: r.url,
    allNodes: r.all_nodes === 1,
    nodeIds,
    intervalSeconds: r.interval_seconds,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
  };
}

export function listTargets(): ProbeTarget[] {
  const rows = db
    .prepare('SELECT * FROM probe_targets ORDER BY created_at, id')
    .all() as unknown as TargetRow[];
  const assigned = new Map<string, string[]>();
  for (const a of db.prepare('SELECT target_id, node_id FROM probe_assignments').all() as Array<{
    target_id: string;
    node_id: string;
  }>) {
    assigned.set(a.target_id, [...(assigned.get(a.target_id) ?? []), a.node_id]);
  }
  return rows.map((r) => toTarget(r, assigned.get(r.id) ?? []));
}

export function getTarget(id: string): ProbeTarget | null {
  return listTargets().find((t) => t.id === id) ?? null;
}

/** 这个目标归不归这台机器测 */
export const covers = (t: ProbeTarget, nodeId: string) =>
  t.kind !== 'http' && (t.allNodes || t.nodeIds.includes(nodeId));

function cleanName(v: unknown): string {
  const s = typeof v === 'string' ? v.trim().slice(0, 40) : '';
  if (!s) throw new ProbeError('请填写名称');
  return s;
}

function cleanHost(v: unknown): string {
  const raw = typeof v === 'string' ? v.trim() : '';
  if (!raw) throw new ProbeError('请填写地址');
  const bare = raw.replace(/^\[(.*)\]$/, '$1');
  if (isIP(bare)) return bare;
  if (raw.includes('/')) throw new ProbeError('地址只填域名或 IP，不要带 http:// 和路径');
  if (raw.includes(':')) throw new ProbeError('端口单独填，不要写在地址里');
  const ascii = domainToASCII(raw);
  if (!ascii || ascii.length > 253 || !/^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?\.?$/i.test(ascii)) {
    throw new ProbeError('地址不是一个有效的域名或 IP');
  }
  return ascii;
}

function cleanPort(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new ProbeError('端口要在 1 到 65535 之间');
  return n;
}

function cleanUrl(v: unknown): string {
  const raw = typeof v === 'string' ? v.trim() : '';
  if (!raw) throw new ProbeError('请填写网址');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ProbeError('网址不完整，要以 https:// 或 http:// 开头');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ProbeError('网址只支持 https 和 http');
  if (u.username || u.password) throw new ProbeError('网址里不能带用户名和密码');
  if (raw.length > 500) throw new ProbeError('网址太长了');
  u.hash = '';
  return u.toString();
}

function cleanInterval(v: unknown, fallback: number): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!(INTERVALS as readonly number[]).includes(n)) {
    throw new ProbeError(`间隔只能是 ${INTERVALS.join('、')} 秒`);
  }
  return n;
}

function cleanNodes(allNodes: boolean, v: unknown): string[] {
  if (allNodes) return [];
  const known = new Set(
    (db.prepare('SELECT id FROM nodes').all() as Array<{ id: string }>).map((r) => r.id),
  );
  const ids = [...new Set(Array.isArray(v) ? v.map(String) : [])].filter((id) => known.has(id));
  if (ids.length === 0) throw new ProbeError('至少选一台机器来测');
  return ids;
}

function writeTarget(t: ProbeTarget, now: number): ProbeTarget {
  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO probe_targets
         (id,name,kind,host,port,url,all_nodes,interval_seconds,enabled,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, host=excluded.host, port=excluded.port, url=excluded.url,
         all_nodes=excluded.all_nodes, interval_seconds=excluded.interval_seconds,
         enabled=excluded.enabled, updated_at=excluded.updated_at`,
    ).run(
      t.id, t.name, t.kind, t.host, t.port, t.url, t.allNodes ? 1 : 0,
      t.intervalSeconds, t.enabled ? 1 : 0, t.createdAt, now,
    );
    db.prepare('DELETE FROM probe_assignments WHERE target_id=?').run(t.id);
    const assign = db.prepare('INSERT INTO probe_assignments (target_id,node_id) VALUES (?,?)');
    for (const nodeId of t.nodeIds) assign.run(t.id, nodeId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return t;
}

export function createTarget(input: ProbeInput, now = Date.now()): ProbeTarget {
  const kind = input.kind;
  if (kind !== 'tcp' && kind !== 'icmp' && kind !== 'http') throw new ProbeError('不支持的探测类型');
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM probe_targets').get() as { n: number };
  if (n >= MAX_TARGETS) throw new ProbeError(`最多 ${MAX_TARGETS} 个探测目标`, 409);

  const http = kind === 'http';
  const allNodes = http || input.allNodes !== false;
  return writeTarget(
    {
      id: `pb_${randomUUID()}`,
      name: cleanName(input.name),
      kind,
      host: http ? '' : cleanHost(input.host),
      port: kind === 'tcp' ? cleanPort(input.port) : 0,
      url: http ? cleanUrl(input.url) : '',
      allNodes,
      nodeIds: cleanNodes(allNodes, input.nodeIds),
      intervalSeconds: cleanInterval(input.intervalSeconds, DEFAULT_INTERVAL),
      enabled: input.enabled !== false,
      createdAt: now,
    },
    now,
  );
}

/**
 * 改一个目标。类型不能改：换了类型，前后的数字就不是同一种东西了，删掉重建更诚实。
 *
 * 改地址则允许，历史也留着 —— 目标是靠名字认的，"香港入口"换了 IP 还是香港入口。
 */
export function updateTarget(id: string, input: ProbeInput, now = Date.now()): ProbeTarget {
  const prev = getTarget(id);
  if (!prev) throw new ProbeError('这个探测目标已经不在了', 404);
  if (input.kind !== undefined && input.kind !== prev.kind) {
    throw new ProbeError('类型不能改，请删掉重新建一个');
  }

  const http = prev.kind === 'http';
  const allNodes = http || (input.allNodes === undefined ? prev.allNodes : input.allNodes !== false);
  const touchesNodes = input.allNodes !== undefined || input.nodeIds !== undefined;
  const next: ProbeTarget = {
    ...prev,
    name: input.name === undefined ? prev.name : cleanName(input.name),
    host: http || input.host === undefined ? prev.host : cleanHost(input.host),
    port: prev.kind !== 'tcp' || input.port === undefined ? prev.port : cleanPort(input.port),
    url: !http || input.url === undefined ? prev.url : cleanUrl(input.url),
    allNodes,
    // 没碰机器范围就原样留着：选中的那台可能刚被删掉，不该因此连改个名字都保存不了
    nodeIds: touchesNodes ? cleanNodes(allNodes, input.nodeIds ?? prev.nodeIds) : prev.nodeIds,
    intervalSeconds: cleanInterval(input.intervalSeconds, prev.intervalSeconds),
    enabled: input.enabled === undefined ? prev.enabled : input.enabled !== false,
  };
  writeTarget(next, now);
  /*
   * 换了网址、或者停用过一阵，上一次的状态就不作数了。
   * 留着的话，页面上会挂着旧网址的证书天数，"连续失败"也会从旧网址接着往下数。
   */
  if (next.url !== prev.url || next.enabled !== prev.enabled) {
    db.prepare('DELETE FROM probe_sites WHERE target_id=?').run(id);
  }
  return next;
}

export function deleteTarget(id: string): boolean {
  db.exec('BEGIN');
  try {
    const gone = Number(db.prepare('DELETE FROM probe_targets WHERE id=?').run(id).changes) > 0;
    for (const table of ['probe_assignments', 'probe_results', 'probe_rollup', 'probe_sites']) {
      db.prepare(`DELETE FROM ${table} WHERE target_id=?`).run(id);
    }
    db.exec('COMMIT');
    return gone;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ————————————————————————————————————————————————————————
// 下发给采集端
// ————————————————————————————————————————————————————————

export interface ProbeTask {
  id: string;
  kind: 'tcp' | 'icmp';
  host: string;
  port: number;
  intervalSeconds: number;
}

export interface ProbePlan {
  rev: string;
  tasks: ProbeTask[];
}

/** 这台机器该测什么。rev 是内容的指纹，内容没变它就不变 */
export function planFor(nodeId: string): ProbePlan {
  const tasks = (
    db
      .prepare(
        `SELECT id, kind, host, port, interval_seconds FROM probe_targets t
         WHERE enabled=1 AND kind<>'http'
           AND (all_nodes=1 OR EXISTS (
             SELECT 1 FROM probe_assignments a WHERE a.target_id=t.id AND a.node_id=?))
         ORDER BY created_at, id`,
      )
      .all(nodeId) as unknown as TargetRow[]
  ).map(
    (r): ProbeTask => ({
      id: r.id,
      kind: r.kind as ProbeTask['kind'],
      host: r.host,
      port: r.port,
      intervalSeconds: r.interval_seconds,
    }),
  );
  const rev = createHash('sha256').update(JSON.stringify(tasks)).digest('hex').slice(0, 12);
  return { rev, tasks };
}

/**
 * 每台机器最近一次说了自己的探测处于什么状态。
 *
 * 只放内存：每三秒就会重新说一遍，面板重启之后几秒钟就补齐了。
 */
const agentSays = new Map<string, 'ready' | 'off' | 'no_secret'>();

/** 采集端用 -probes=false 关掉了探测时报的版本号 */
const REV_OFF = 'off';

/**
 * 上报里带来的探测部分：收下结果，任务有变化就返回新任务。
 *
 * 没有独立密钥的机器两头都不给走 —— 共享 token 每台机器上都读得到，
 * 拿它就能看到别台机器在测哪些内网地址，也能替别台机器编造结果。
 */
export function handleAgentProbes(
  nodeId: string,
  report: { probeRev?: unknown; probeResults?: unknown },
  secretOk: boolean,
  now = Date.now(),
): ProbePlan | null {
  // 0.4.0 之前的采集端没有这个字段，给它任务它也不认得
  if (typeof report.probeRev !== 'string') {
    agentSays.delete(nodeId);
    return null;
  }
  agentSays.set(nodeId, !secretOk ? 'no_secret' : report.probeRev === REV_OFF ? 'off' : 'ready');
  if (!secretOk) return null;

  ingestResults(nodeId, report.probeResults, now);
  if (report.probeRev === REV_OFF) return null;
  const plan = planFor(nodeId);
  return plan.rev === report.probeRev ? null : plan;
}

/** 0.4.0 起的采集端才会测 */
function versionCanProbe(version: string): boolean {
  const m = /^v?(\d+)\.(\d+)/.exec(version);
  return m !== null && (Number(m[1]) > 0 || Number(m[2]) >= 4);
}

export type AgentProbeState = 'ready' | 'off' | 'no_secret' | 'too_old';

export function agentProbeState(node: { id: string; agentVersion: string }): AgentProbeState {
  return agentSays.get(node.id) ?? (versionCanProbe(node.agentVersion) ? 'ready' : 'too_old');
}

// ————————————————————————————————————————————————————————
// 收结果
// ————————————————————————————————————————————————————————

/** 和面板断开期间采集端会把结果攒着，恢复后补报。最多认这么久以前的 */
const MAX_AGE_MS = 60 * MINUTE;
const MAX_RESULTS = 200;
/** 采集端每轮发五个包，留点余量给以后 */
const MAX_PACKETS = 20;

/** 代码由采集端给出（agent/probe.go），probes.test.ts 会拿 Go 源码核对有没有漏掉的 */
export const ERROR_TEXT: Record<string, string> = {
  dns: '域名解析不到',
  refused: '连接被拒绝',
  unreachable: '网络不可达',
  timeout: '没有回应',
  permission: '没有发 ICMP 的权限',
  failed: '探测失败',
};

const finite = (v: unknown, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
};

const insertResult = () =>
  db.prepare(
    `INSERT OR REPLACE INTO probe_results (target_id,node_id,ts,sent,lost,rtt_sum,rtt_max,error)
     VALUES (?,?,?,?,?,?,?,?)`,
  );

function ingestResults(nodeId: string, raw: unknown, now: number): void {
  if (!Array.isArray(raw) || raw.length === 0) return;
  const mine = new Set(
    listTargets()
      .filter((t) => t.enabled && covers(t, nodeId))
      .map((t) => t.id),
  );

  let earliest = Infinity;
  db.exec('BEGIN');
  try {
    const ins = insertResult();
    for (const item of raw.slice(0, MAX_RESULTS)) {
      const r = (item ?? {}) as Record<string, unknown>;
      const id = String(r.id ?? '');
      // 刚删掉或者刚改派给别人的目标，还会有一两条在路上
      if (!mine.has(id)) continue;
      const sent = Math.trunc(finite(r.sent, MAX_PACKETS));
      const lost = Math.min(sent, Math.trunc(finite(r.lost, MAX_PACKETS)));
      const got = sent - lost;
      /*
       * 采集端只说"多久以前测的"，时刻由面板换算。
       * 直接信它的时钟，一台慢了八小时的机器会把结果写到昨天去。
       */
      const ts = Math.round(now - finite(r.ageMs, MAX_AGE_MS));
      const code = String(r.error ?? '');
      ins.run(
        id, nodeId, ts, sent, lost,
        got > 0 ? finite(r.rttAvg, 60_000) * got : 0,
        got > 0 ? finite(r.rttMax, 60_000) : 0,
        Object.hasOwn(ERROR_TEXT, code) ? code : '',
      );
      earliest = Math.min(earliest, ts);
    }
    if (earliest < watermark(FINE_MS)) rewind(earliest);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ————————————————————————————————————————————————————————
// 汇总与清理
// ————————————————————————————————————————————————————————

/** 等采集端把刚测完的那一轮报上来再收桶，省得每个桶都要回退重算一次 */
const SETTLE_MS = 15_000;

const floorTo = (ts: number, step: number) => Math.floor(ts / step) * step;
const markKey = (res: number) => `probe_rollup_until_${res}`;

/** 汇总收到了哪个时刻（不含）。0 = 还没收过 */
function watermark(res: number): number {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(markKey(res)) as
    | { value: string }
    | undefined;
  return row ? Number(row.value) || 0 : 0;
}

function setWatermark(res: number, until: number): void {
  db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)').run(markKey(res), String(until));
}

/**
 * 补报的结果落进了已经收过的桶：把水位退回去，下一轮整桶重算。
 *
 * 重算是覆盖写，做几次都一样；原始结果至少留两小时，补报最多一小时前的，
 * 所以要重算的那几桶原料一定还在。
 */
function rewind(ts: number): void {
  setWatermark(FINE_MS, floorTo(ts, FINE_MS));
  setWatermark(COARSE_MS, Math.min(watermark(COARSE_MS), floorTo(ts, COARSE_MS)));
}

const RAW_COLS = `sent, lost, rtt_sum, rtt_max,
  CASE WHEN sent > 0 THEN lost * 1.0 / sent ELSE 0 END AS loss_max`;
const ROLLED_COLS = 'sent, lost, rtt_sum, rtt_max, loss_max';
const SUMS = 'SUM(sent) AS sent, SUM(lost) AS lost, SUM(rtt_sum) AS rtt_sum, MAX(rtt_max) AS rtt_max, MAX(loss_max) AS loss_max';

function rollup(now: number): void {
  let fineFrom = watermark(FINE_MS);
  if (fineFrom === 0) {
    const first = db.prepare('SELECT MIN(ts) AS ts FROM probe_results').get() as { ts: number | null };
    if (first.ts == null) return;
    fineFrom = floorTo(first.ts, FINE_MS);
  }
  const fineTo = Math.max(fineFrom, floorTo(now - SETTLE_MS, FINE_MS));

  db.exec('BEGIN');
  try {
    if (fineTo > fineFrom) {
      db.prepare(
        `INSERT OR REPLACE INTO probe_rollup (target_id,node_id,res,ts,${ROLLED_COLS})
         SELECT target_id, node_id, ${FINE_MS}, (ts / ${FINE_MS}) * ${FINE_MS} AS bucket, ${SUMS}
         FROM (SELECT target_id, node_id, ts, ${RAW_COLS} FROM probe_results WHERE ts >= ? AND ts < ?)
         GROUP BY target_id, node_id, bucket`,
      ).run(fineFrom, fineTo);
      setWatermark(FINE_MS, fineTo);
    }
    const coarseTo = floorTo(fineTo, COARSE_MS);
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
    `INSERT OR REPLACE INTO probe_rollup (target_id,node_id,res,ts,${ROLLED_COLS})
     SELECT target_id, node_id, ${COARSE_MS}, (ts / ${COARSE_MS}) * ${COARSE_MS} AS bucket, ${SUMS}
     FROM probe_rollup WHERE res = ${FINE_MS} AND ts >= ? AND ts < ?
     GROUP BY target_id, node_id, bucket`,
  ).run(from, to);
}

/** 每分钟一次：先收再清。清理不越过水位，道理和 history.ts 的 maintainHistory 一样 */
export function maintainProbes(retention: Retention, now = Date.now()): void {
  let failure: unknown;
  try {
    rollup(now);
  } catch (err) {
    failure = err;
  }

  const rawCutoff = Math.min(now - retention.rawHours * COARSE_MS, watermark(FINE_MS));
  if (rawCutoff > 0) db.prepare('DELETE FROM probe_results WHERE ts < ?').run(rawCutoff);
  const fineCutoff = Math.min(now - retention.fineDays * DAY, watermark(COARSE_MS));
  const prune = db.prepare('DELETE FROM probe_rollup WHERE res = ? AND ts < ?');
  if (fineCutoff > 0) prune.run(FINE_MS, fineCutoff);
  if (retention.coarseDays > 0) prune.run(COARSE_MS, now - retention.coarseDays * DAY);

  if (failure) throw failure;
}

// ————————————————————————————————————————————————————————
// 读：某台机器的线路
// ————————————————————————————————————————————————————————

/**
 * 曲线的取法。短区间直接读原始结果，长区间读汇总。
 *
 * stepMs 是最细的步长：目标的间隔更长时会放宽，见 getNodeProbes。
 */
export const PROBE_RANGES = {
  '1h': { spanMs: 60 * MINUTE, res: 0, stepMs: 2 * MINUTE },
  '6h': { spanMs: 6 * 60 * MINUTE, res: 0, stepMs: 5 * MINUTE },
  '24h': { spanMs: DAY, res: 0, stepMs: 10 * MINUTE },
  '7d': { spanMs: 7 * DAY, res: FINE_MS, stepMs: 30 * MINUTE },
  '30d': { spanMs: 30 * DAY, res: COARSE_MS, stepMs: 2 * COARSE_MS },
} as const;

export type ProbeRange = keyof typeof PROBE_RANGES;

export function isProbeRange(v: string | undefined): v is ProbeRange {
  return v != null && Object.hasOwn(PROBE_RANGES, v);
}

export interface ProbePoint {
  ts: number;
  /** 平均延迟，毫秒。null = 这一段一个包都没回来 */
  ms: number | null;
  /** 最慢的那个包 */
  msMax: number | null;
  /** 丢包百分比。null = 这一段没测成 */
  loss: number | null;
  /** 丢得最狠的那一轮 */
  lossMax: number | null;
}

export interface NodeProbe {
  id: string;
  name: string;
  kind: 'tcp' | 'icmp';
  /** 只给能管理探测目标的人，见 sanitizeAddress */
  address: string;
  intervalSeconds: number;
  /** 最近一轮。null = 还没有结果 */
  last: { ts: number; ms: number | null; loss: number | null; error: string } | null;
  /** 整个区间合计 */
  ms: number | null;
  loss: number | null;
  points: ProbePoint[];
}

export interface NodeProbes {
  state: AgentProbeState;
  since: number;
  until: number;
  stepMs: number;
  probes: NodeProbe[];
}

interface Sums {
  sent: number;
  lost: number;
  rtt_sum: number;
  rtt_max: number;
  loss_max: number;
}

const round1 = (v: number) => Math.round(v * 10) / 10;
const avgMs = (s: Pick<Sums, 'sent' | 'lost' | 'rtt_sum'>) =>
  s.sent > s.lost ? round1(s.rtt_sum / (s.sent - s.lost)) : null;
const lossPct = (s: Pick<Sums, 'sent' | 'lost'>) => (s.sent > 0 ? round1((s.lost / s.sent) * 100) : null);

/**
 * 某一段的数据源：汇总表收到哪儿算哪儿，再往后接原始结果。
 * res = 0 时只读原始结果。
 */
function sumsBy(
  targetId: string,
  nodeId: string,
  res: number,
  since: number,
  stepMs: number,
): Array<Sums & { bucket: number }> {
  const until = res === 0 ? since : Math.max(watermark(res), since);
  return db
    .prepare(
      `SELECT (ts / ${stepMs}) * ${stepMs} AS bucket, ${SUMS} FROM (
         SELECT ts, ${ROLLED_COLS} FROM probe_rollup
          WHERE target_id=? AND node_id=? AND res=? AND ts >= ? AND ts < ?
         UNION ALL
         SELECT ts, ${RAW_COLS} FROM probe_results WHERE target_id=? AND node_id=? AND ts >= ?
       ) GROUP BY bucket ORDER BY bucket`,
    )
    .all(targetId, nodeId, res, since, until, targetId, nodeId, until) as unknown as Array<
    Sums & { bucket: number }
  >;
}

const addressOf = (t: ProbeTarget) =>
  t.kind === 'tcp' ? `${isIP(t.host) === 6 ? `[${t.host}]` : t.host}:${t.port}` : t.host;

export function getNodeProbes(
  node: { id: string; agentVersion: string },
  range: ProbeRange,
  now = Date.now(),
): NodeProbes {
  const targets = listTargets().filter((t) => t.enabled && covers(t, node.id));
  const { spanMs, res, stepMs: finest } = PROBE_RANGES[range];
  /*
   * 所有目标共用一条时间轴，步长至少是最长间隔的两倍。
   * 步长等于间隔的话，某一轮晚了一秒就会掉进下一格，曲线上平白多出一个缺口。
   */
  const longest = targets.reduce((a, t) => Math.max(a, t.intervalSeconds), 0);
  const stepMs = Math.max(finest, longest * 2000);
  const since = floorTo(now - spanMs, stepMs);

  const latest = db.prepare(
    'SELECT * FROM probe_results WHERE target_id=? AND node_id=? ORDER BY ts DESC LIMIT 1',
  );

  return {
    state: agentProbeState(node),
    since,
    until: now,
    stepMs,
    probes: targets.map((t) => {
      const rows = sumsBy(t.id, node.id, res, since, stepMs);
      const total = rows.reduce(
        (a, r) => ({ sent: a.sent + r.sent, lost: a.lost + r.lost, rtt_sum: a.rtt_sum + r.rtt_sum }),
        { sent: 0, lost: 0, rtt_sum: 0 },
      );
      const last = latest.get(t.id, node.id) as unknown as
        | (Sums & { ts: number; error: string })
        | undefined;
      return {
        id: t.id,
        name: t.name,
        kind: t.kind as 'tcp' | 'icmp',
        address: addressOf(t),
        intervalSeconds: t.intervalSeconds,
        last: last
          ? { ts: last.ts, ms: avgMs(last), loss: lossPct(last), error: ERROR_TEXT[last.error] ?? '' }
          : null,
        ms: avgMs(total),
        loss: lossPct(total),
        points: rows.map((r) => ({
          ts: r.bucket,
          ms: avgMs(r),
          msMax: r.sent > r.lost ? round1(r.rtt_max) : null,
          loss: lossPct(r),
          lossMax: r.sent > 0 ? round1(r.loss_max * 100) : null,
        })),
      };
    }),
  };
}

/** 没有管理权限的人只看名字和结果。地址往往是内网的，拼起来就是一张拓扑图 */
export function hideAddresses(view: NodeProbes): NodeProbes {
  return { ...view, probes: view.probes.map((p) => ({ ...p, address: '' })) };
}

// ————————————————————————————————————————————————————————
// 丢包告警要看的那段窗口
// ————————————————————————————————————————————————————————

export interface LossWindow {
  target: ProbeTarget;
  nodeId: string;
  windowMs: number;
  /** 窗口里测成了几轮、其中几轮有丢包 */
  rounds: number;
  lossyRounds: number;
  /** 窗口里至少要有这么多轮才算数 */
  needed: number;
  /** 0–100 */
  loss: number;
  /** 最近一次出错的说法，全丢时用来说明原因 */
  reason: string;
}

/** 至少看五分钟；间隔长的目标按五轮算，不然窗口里只有一两轮，说明不了什么 */
export function lossWindows(nodeIds: string[], now = Date.now()): LossWindow[] {
  const query = db.prepare(
    `SELECT COUNT(*) AS rounds, COALESCE(SUM(lost > 0),0) AS lossy,
            COALESCE(SUM(sent),0) AS sent, COALESCE(SUM(lost),0) AS lost,
            (SELECT error FROM probe_results e
              WHERE e.target_id=r.target_id AND e.node_id=r.node_id AND e.ts > ? AND e.error<>''
              ORDER BY ts DESC LIMIT 1) AS error
     FROM probe_results r WHERE target_id=? AND node_id=? AND ts > ? AND sent > 0`,
  );
  const out: LossWindow[] = [];
  for (const target of listTargets()) {
    if (!target.enabled || target.kind === 'http') continue;
    const intervalMs = target.intervalSeconds * 1000;
    const windowMs = Math.max(5 * MINUTE, 5 * intervalMs);
    const since = now - windowMs;
    for (const nodeId of nodeIds) {
      if (!covers(target, nodeId)) continue;
      const r = query.get(since, target.id, nodeId, since) as {
        rounds: number;
        lossy: number;
        sent: number;
        lost: number;
        error: string | null;
      };
      out.push({
        target,
        nodeId,
        windowMs,
        rounds: r.rounds,
        lossyRounds: r.lossy,
        // 上报有几秒的延迟，窗口里常常少一轮
        needed: Math.floor(windowMs / intervalMs) - 1,
        loss: r.sent > 0 ? (r.lost / r.sent) * 100 : 0,
        reason: ERROR_TEXT[r.error ?? ''] ?? '',
      });
    }
  }
  return out;
}

// ————————————————————————————————————————————————————————
// 网址
// ————————————————————————————————————————————————————————

/** 连续失败这么多次才算打不开。单次失败多半是线路抖了一下 */
export const DOWN_AFTER = 2;

export interface SiteState {
  id: string;
  name: string;
  /** 只给能管理探测目标的人 */
  url: string;
  /** pending = 还没测过；shaky = 刚失败一次，再确认一轮 */
  state: 'pending' | 'up' | 'shaky' | 'down';
  checkedAt: number;
  status: number;
  ms: number;
  error: string;
  downSince: number;
  certExpiresAt: number;
}

export interface SiteView extends SiteState {
  /** 可用率百分比。null = 这段时间没有数据 */
  uptime24h: number | null;
  uptime30d: number | null;
}

interface SiteRow {
  target_id: string;
  checked_at: number;
  ok: number;
  status: number;
  ms: number;
  error: string;
  fail_streak: number;
  down_since: number;
  cert_expires_at: number;
}

const siteRow = (id: string) =>
  db.prepare('SELECT * FROM probe_sites WHERE target_id=?').get(id) as unknown as SiteRow | undefined;

/** 向下取两位小数：99.996% 写成 100% 等于说这段时间一次都没断过 */
function uptime(targetId: string, spanMs: number, res: number, now: number): number | null {
  const s = sumsBy(targetId, PANEL, res, floorTo(now - spanMs, res || MINUTE), spanMs * 2).reduce(
    (a, r) => ({ sent: a.sent + r.sent, lost: a.lost + r.lost }),
    { sent: 0, lost: 0 },
  );
  return s.sent > 0 ? Math.floor(((s.sent - s.lost) / s.sent) * 10_000) / 100 : null;
}

/** 每个启用中的网址现在怎么样。告警每 15 秒看一遍，所以不带可用率 */
export function siteStates(): SiteState[] {
  return listTargets()
    .filter((t) => t.enabled && t.kind === 'http')
    .map((t) => {
      const r = siteRow(t.id);
      return {
        id: t.id,
        name: t.name,
        url: t.url,
        state: !r ? 'pending' : r.ok === 1 ? 'up' : r.fail_streak >= DOWN_AFTER ? 'down' : 'shaky',
        checkedAt: r?.checked_at ?? 0,
        status: r?.status ?? 0,
        ms: r?.ms ?? 0,
        error: r?.error ?? '',
        downSince: r?.down_since ?? 0,
        certExpiresAt: r?.cert_expires_at ?? 0,
      };
    });
}

export function listSites(now = Date.now()): SiteView[] {
  return siteStates().map((site) => ({
    ...site,
    uptime24h: uptime(site.id, DAY, 0, now),
    uptime30d: uptime(site.id, 30 * DAY, COARSE_MS, now),
  }));
}

export function recordSiteCheck(targetId: string, r: SiteCheck, now = Date.now()): void {
  const prev = siteRow(targetId);
  db.exec('BEGIN');
  try {
    insertResult().run(targetId, PANEL, now, 1, r.ok ? 0 : 1, r.ok ? r.ms : 0, r.ok ? r.ms : 0, '');
    db.prepare(
      `INSERT OR REPLACE INTO probe_sites
         (target_id,checked_at,ok,status,ms,error,fail_streak,down_since,cert_expires_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(
      targetId,
      now,
      r.ok ? 1 : 0,
      r.status,
      r.ms,
      r.error,
      r.ok ? 0 : (prev?.fail_streak ?? 0) + 1,
      r.ok ? 0 : prev?.down_since || now,
      // 这次没握上手就沿用上次的到期日：站点挂了不等于证书没了
      r.certExpiresAt || prev?.cert_expires_at || 0,
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const inFlight = new Set<string>();

/** 把到点的网址都测一遍。每几秒调一次，返回这次测了几个 */
export async function runSiteChecks(
  opts: { now?: () => number; timeoutMs?: number } = {},
): Promise<number> {
  const clock = opts.now ?? Date.now;
  const now = clock();
  const due = listTargets().filter((t) => {
    if (t.kind !== 'http' || !t.enabled || inFlight.has(t.id) || t.id.startsWith(DEMO_PREFIX)) return false;
    return now - (siteRow(t.id)?.checked_at ?? 0) >= t.intervalSeconds * 1000;
  });

  await Promise.all(
    due.map(async (t) => {
      inFlight.add(t.id);
      try {
        const result = await checkSite(t.url, opts.timeoutMs);
        // 测的这几秒里目标可能被删了、停了或者换了网址，那这个结果就不是它的了
        const still = getTarget(t.id);
        if (still?.enabled && still.url === t.url) recordSiteCheck(t.id, result, clock());
      } finally {
        inFlight.delete(t.id);
      }
    }),
  );
  return due.length;
}

// ————————————————————————————————————————————————————————
// 管理页
// ————————————————————————————————————————————————————————

export interface ProbeAdminView extends ProbeTarget {
  /** 测它的每台机器最近一轮的结果 */
  results: Array<{
    nodeId: string;
    nodeName: string;
    state: AgentProbeState;
    ts: number;
    ms: number | null;
    loss: number | null;
    error: string;
  }>;
  /** 只有 http 才有 */
  site: SiteView | null;
}

export function listForAdmin(
  nodes: Array<{ id: string; name: string; agentVersion: string }>,
  now = Date.now(),
): ProbeAdminView[] {
  const sites = new Map(listSites(now).map((s) => [s.id, s]));
  const latest = db.prepare(
    'SELECT * FROM probe_results WHERE target_id=? AND node_id=? ORDER BY ts DESC LIMIT 1',
  );
  return listTargets().map((t) => ({
    ...t,
    results: nodes
      .filter((n) => covers(t, n.id))
      .map((n) => {
        const r = latest.get(t.id, n.id) as unknown as
          | (Sums & { ts: number; error: string })
          | undefined;
        return {
          nodeId: n.id,
          nodeName: n.name,
          state: agentProbeState(n),
          ts: r?.ts ?? 0,
          ms: r ? avgMs(r) : null,
          loss: r ? lossPct(r) : null,
          error: ERROR_TEXT[r?.error ?? ''] ?? '',
        };
      }),
    site: sites.get(t.id) ?? null,
  }));
}
