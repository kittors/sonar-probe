/**
 * 演示面板用的探测目标和结果。
 *
 * 地址都是编的，面板不会真去测它们（见 probes.ts 的 DEMO_PREFIX），结果全在这里生成。
 */

import { db, DEMO_PREFIX } from '../db.js';
import { COARSE_MS, FINE_MS } from '../history.js';
import { covers, listTargets, recordSiteCheck, type ProbeKind } from '../probes.js';
import { Rng } from './rng.js';

const MINUTE = 60_000;
const DAY = 86_400_000;
const PACKETS = 5;

interface Demo {
  id: string;
  name: string;
  kind: ProbeKind;
  host?: string;
  port?: number;
  url?: string;
  /** 证书还剩几天 */
  certDays?: number;
}

const TARGETS: Demo[] = [
  { id: 'line_ct', name: '上海电信', kind: 'icmp', host: 'sh-ct.example.com' },
  { id: 'line_cu', name: '北京联通', kind: 'icmp', host: 'bj-cu.example.com' },
  { id: 'line_cm', name: '广州移动', kind: 'icmp', host: 'gz-cm.example.com' },
  { id: 'line_db', name: '主库', kind: 'tcp', host: 'db.internal.example.com', port: 5432 },
  { id: 'site_www', name: '官网', kind: 'http', url: 'https://www.example.com/', certDays: 71 },
  { id: 'site_api', name: 'API 网关', kind: 'http', url: 'https://api.example.com/healthz', certDays: 6 },
  { id: 'site_docs', name: '文档站', kind: 'http', url: 'https://docs.example.com/', certDays: 43 },
];

/** 晚高峰 0–1。演示数据统一按东八区算，跨境线路拥塞看的是这一头的作息 */
function congestion(ts: number): number {
  const h = ((ts + 8 * 3600_000) % DAY) / 3600_000;
  const off = Math.abs(h - 21.5);
  return Math.exp(-(Math.min(off, 24 - off) ** 2) / 5);
}

interface Sample {
  sent: number;
  lost: number;
  sum: number;
  max: number;
  worst: number;
}

/** 一条线路的脾气由目标和机器决定，跨重启保持不变 */
function lineOf(targetId: string, nodeId: string) {
  const rng = new Rng(`${targetId}:${nodeId}`);
  return { base: rng.float(targetId.includes('_db') ? 2 : 28, 190), swing: rng.float(4, 70), bad: rng.float(0, 0.16) };
}

/** 造 packets 个包的合计 */
function sample(line: ReturnType<typeof lineOf>, rng: Rng, ts: number, packets: number): Sample {
  const busy = congestion(ts);
  const pLoss = 0.002 + line.bad * busy;
  let lost = 0;
  for (let i = 0; i < packets; i++) if (rng.bool(pLoss)) lost++;
  const avg = line.base + line.swing * busy + rng.float(-1.5, 3);
  const got = packets - lost;
  return {
    sent: packets,
    lost,
    sum: avg * got,
    max: got > 0 ? avg + rng.float(1, 6 + line.swing * busy) : 0,
    worst: Math.min(1, (lost / packets) * rng.float(1, 4)),
  };
}

const insertRaw = () =>
  db.prepare(
    `INSERT OR REPLACE INTO probe_results (target_id,node_id,ts,sent,lost,rtt_sum,rtt_max,error)
     VALUES (?,?,?,?,?,?,?,?)`,
  );

/** 建好目标并回填 30 天。外层已经开着事务 */
export function seedProbes(nodeIds: string[], now: number): void {
  const addTarget = db.prepare(
    `INSERT OR IGNORE INTO probe_targets
       (id,name,kind,host,port,url,all_nodes,interval_seconds,enabled,created_at,updated_at)
     VALUES (?,?,?,?,?,?,1,60,1,?,?)`,
  );
  const raw = insertRaw();
  const rolled = db.prepare(
    `INSERT OR REPLACE INTO probe_rollup (target_id,node_id,res,ts,sent,lost,rtt_sum,rtt_max,loss_max)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  // 最近一天给原始结果，再往前一周给 5 分钟桶，更早的直接给小时桶：每种区间都有得看，又不用写几十万行
  const rawFrom = Math.floor((now - DAY) / FINE_MS) * FINE_MS;
  const fineFrom = Math.floor((rawFrom - 7 * DAY) / COARSE_MS) * COARSE_MS;
  const start = fineFrom - 23 * DAY;

  TARGETS.forEach((t, i) => {
    const id = DEMO_PREFIX + t.id;
    addTarget.run(id, t.name, t.kind, t.host ?? '', t.port ?? 0, t.url ?? '', now - 30 * DAY + i, now);
    const http = t.kind === 'http';
    for (const nodeId of http ? [''] : nodeIds) {
      const line = http ? { base: 120, swing: 40, bad: 0.004 } : lineOf(id, nodeId);
      const rng = new Rng(`${id}:${nodeId}:history`);
      const perRound = http ? 1 : PACKETS;
      const bucket = (res: number, ts: number) => {
        const s = sample(line, rng, ts, (perRound * res) / MINUTE);
        rolled.run(id, nodeId, res, ts, s.sent, s.lost, s.sum, s.max, s.worst);
      };
      for (let ts = start; ts < fineFrom; ts += COARSE_MS) bucket(COARSE_MS, ts);
      for (let ts = fineFrom; ts < rawFrom; ts += FINE_MS) bucket(FINE_MS, ts);
      for (let ts = rawFrom; ts < now - MINUTE; ts += MINUTE) {
        const s = sample(line, rng, ts, perRound);
        raw.run(id, nodeId, ts, s.sent, s.lost, s.sum, s.max, s.lost === s.sent ? 'timeout' : '');
      }
    }
  });

  // 从这两处接着收，和真的收过一样
  const mark = db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)');
  mark.run(`probe_rollup_until_${FINE_MS}`, String(rawFrom));
  mark.run(`probe_rollup_until_${COARSE_MS}`, String(fineFrom));
}

let lastRound = 0;

/** 每分钟给每条线路和每个网址加一轮 */
export function tickProbes(onlineNodeIds: string[], now: number): void {
  if (now - lastRound < MINUTE) return;
  lastRound = now;
  const targets = listTargets().filter((t) => t.enabled && t.id.startsWith(DEMO_PREFIX));
  const rng = new Rng(now);

  db.exec('BEGIN');
  try {
    const raw = insertRaw();
    for (const t of targets) {
      for (const nodeId of onlineNodeIds) {
        if (!covers(t, nodeId)) continue;
        const s = sample(lineOf(t.id, nodeId), rng, now, PACKETS);
        raw.run(t.id, nodeId, now, s.sent, s.lost, s.sum, s.max, s.lost === s.sent ? 'timeout' : '');
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  for (const t of targets) {
    if (t.kind !== 'http') continue;
    const demo = TARGETS.find((d) => DEMO_PREFIX + d.id === t.id);
    recordSiteCheck(
      t.id,
      {
        ok: true,
        status: 200,
        ms: Math.round(120 + 40 * congestion(now) + rng.float(-20, 60)),
        error: '',
        certExpiresAt: t.createdAt + (30 + (demo?.certDays ?? 60)) * DAY,
      },
      now,
    );
  }
}
