import { randomBytes, timingSafeEqual } from 'node:crypto';
import { parseAttributionReport, reasonText, type AttributionRecord } from './attribution.js';
import { db } from './db.js';
import { dayKeyIn, getSettings } from './settings.js';
import { logEvent } from './store.js';
import { NodeDeletedError, deletedNode } from './tombstones.js';
import type { Metric } from './types.js';

/**
 * 采集端上报接入
 *
 * agent 报上来的是"开机以来的累计值"和"当前速率"。这里要做两件转换：
 *
 *   累计流量 → 日流量：记住上次的累计值，取差值累加到 daily_traffic。
 *                      机器重启会让累计值归零，差值算出负数，要当成新起点而不是倒扣。
 *
 *   conntrack 快照 → 服务/对端流量：conntrack 条目会过期消失，累计值本身会往下掉，
 *                      所以这两张表对真实节点用覆盖写而不是累加。它表达的是
 *                      "当前活跃连接的流量分布"，回答"谁在吃带宽"已经够了。
 */

export interface AgentNodeInfo {
  id: string;
  name?: string;
  hostname?: string;
  ip?: string;
  countryCode?: string;
  region?: string;
  provider?: string;
  os?: string;
  platform?: string;
  arch?: string;
  kernel?: string;
  cpuModel?: string;
  cpuCores?: number;
  memTotal?: number;
  swapTotal?: number;
  diskTotal?: number;
  tags?: string[];
  agentVersion?: string;
  bootTime?: number;
  trafficQuota?: number;
}

export interface AgentServiceTraffic {
  service: string;
  category?: string;
  rx: number;
  tx: number;
  conns: number;
  ports?: number[];
  pids?: number[];
}

export interface AgentPeerTraffic {
  ip: string;
  rx: number;
  tx: number;
  conns: number;
  ports?: number[];
}

export interface AgentReport {
  nodeId: string;
  metric: Partial<Metric>;
  services?: AgentServiceTraffic[];
  peers?: AgentPeerTraffic[];
  /**
   * services / peers 里装的是增量而非当前快照。0.2.0 起的 agent 才会带。
   *
   * 没带这个标记的上报，归因部分会被丢弃 —— 详见 ingestReport 里的说明。
   */
  attributionDelta?: boolean;
  /** 归因能不能用、卡在哪一步。0.3.0 起的 agent 每次上报都带 */
  attribution?: { ok?: boolean; reason?: string; detail?: string };
  /** 每机独立密钥。没带就只能上报，拿不到下发指令 */
  secret?: string;
  /** 手上这份探测任务的版本。0.4.0 起的 agent 才会带，刚启动时是空串 */
  probeRev?: string;
  /** 上次上报之后测完的探测结果，格式见 probes.ts 的 ingestResults */
  probeResults?: unknown;
  /** SSH 实况，老 agent 不带这一段 */
  ssh?: {
    sshdVersion?: string;
    sshdPort?: number;
    passwordAuth?: boolean | null;
    permitRootLogin?: string;
    hostKeys?: Array<{ type: string; blob: string }>;
    keys?: Array<{
      remoteUser: string;
      fingerprint: string;
      keyType?: string;
      comment?: string;
      options?: string;
    }>;
  };
}

/**
 * 这条上报归到哪一天。
 *
 * 必须和读取端（billing.ts 的周期判定、traffic-rules 的日/月用量）用同一个
 * 时区，否则每天会有几个小时的流量落在读取端认为的"另一天"里。
 * 两边都取自面板设置。
 *
 * 改时区不会重算历史：已经写进 daily_traffic 的行仍按旧时区归属。
 * 换时区当天的那一格会有几个小时的偏差，之后恢复正常 —— 这是设置页里
 * 写明的取舍，重算历史需要逐条采样的原始时间戳，而那些一天多就清掉了。
 */
function nowDay(ts = Date.now()): string {
  return dayKeyIn(getSettings().timezone, ts);
}

/** 回环和私有地址不能当作机器的对外地址。 */
function isRoutableIp(addr: string): boolean {
  if (!addr) return false;
  if (addr.includes(':')) return addr !== '::1';
  const p = addr.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = p as [number, number, number, number];
  if (a === 127 || a === 0) return false;
  if (a === 10) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  return true;
}

export function agentTokenValid(token: string | undefined): boolean {
  const expected = process.env.SONAR_AGENT_TOKEN ?? '';
  // 没配 token 就不开放上报通道 —— 否则任何人都能往面板里塞数据
  if (!expected) return false;
  if (typeof token !== 'string') return false;
  /*
   * 恒定时间比较。
   *
   * `===` 对字符串是短路的：前缀猜对得越多，返回得越晚。这个时间差在本机是纳秒级，
   * 隔着网络几乎不可测，但同一台机器上的其他进程、或者共享宿主的邻居是能量到的。
   * 项目里 auth.ts 早就用了 timingSafeEqual，这里没用只是疏漏。
   */
  return safeCompare(token, expected);
}

/** 长度不同也要走完比较，否则长度本身就泄露了信息 */
function safeCompare(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) {
    // 跟自己比一次，让耗时和长度相同的情况保持在同一量级
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

export function agentIngestEnabled(): boolean {
  return Boolean(process.env.SONAR_AGENT_TOKEN);
}

/**
 * 每机独立密钥
 *
 * SONAR_AGENT_TOKEN 是全机队共享的，任何一台机器的 systemd unit 里都读得到。
 * 在"只上报数据"的年代这不算致命，但一旦通道能反向下发密钥变更，同一个 token
 * 让攻击者可以：
 *
 *   - 拉取**任意** nodeId 的待办指令 → 看到面板打算给哪台机器装谁的钥匙
 *   - 冒充**任意** nodeId 发回执 → 让面板显示一个虚假的"已撤销"
 *
 * 第二条尤其恶劣：它比没有这个功能更糟，因为人会依据那个假状态做安全决策。
 *
 * 所以 nodes.secret（建表时就有、一直空着的那一列）在这里启用：注册时生成并
 * 返回给 agent，之后上报带上它。token 退化成"入队凭据"，secret 才是身份。
 */
export function issueNodeSecret(nodeId: string): string {
  const secret = randomBytes(32).toString('base64url');
  db.prepare('UPDATE nodes SET secret=? WHERE id=?').run(secret, nodeId);
  return secret;
}

export function nodeSecret(nodeId: string): string {
  const row = db.prepare('SELECT secret FROM nodes WHERE id=?').get(nodeId) as
    | { secret: string }
    | undefined;
  return row?.secret ?? '';
}

/**
 * 校验一台机器的身份。
 *
 * secret 没配（老 agent、或还没升级）时返回 false —— 调用方据此只放行上报、
 * 不放行下发。这道闸门让升级是自愿且可回滚的：老 agent 一切如常，
 * 新能力只给验证过身份的那些。
 */
export function nodeSecretValid(nodeId: string, secret: string | undefined): boolean {
  if (!nodeId || typeof secret !== 'string' || !secret) return false;
  const expected = nodeSecret(nodeId);
  if (!expected) return false;
  return safeCompare(secret, expected);
}

/** agent 首次连上或重启后调用，写入机器画像。 */
export function registerAgentNode(info: AgentNodeInfo): { created: boolean } {
  /*
   * 被删除的机器不能借注册回来。
   *
   * 这道判断放在这里而不只是挂在路由上：注册是"没有就新建"，
   * 任何一条走到下面那句 INSERT 的路径漏掉它，删除就形同虚设。
   */
  const tomb = deletedNode(info.id);
  if (tomb) throw new NodeDeletedError(tomb);

  const now = Date.now();
  const existing = db.prepare('SELECT id, source FROM nodes WHERE id = ?').get(info.id) as
    | { id: string; source: string }
    | undefined;

  if (existing) {
    // 已存在的模拟节点不允许被 agent 顶替，避免演示数据和真实数据混淆同一个 id
    if (existing.source === 'sim') {
      throw new Error(`节点 id "${info.id}" 已被模拟器占用，请给 agent 换一个 id`);
    }
    // 换了版本，旧版本留下的归因结论就作废，等新版本自己说
    db.prepare(
      `UPDATE nodes SET attribution_state='', attribution_reason='', attribution_detail='', attribution_since=?
       WHERE id=? AND agent_version != ?`,
    ).run(now, info.id, info.agentVersion ?? '');

    // 地区、厂商、标签也要跟着更新 —— 它们是 agent 启动参数，
    // 改了配置重启后应该立刻反映到面板，而不是只在首次注册时写一次
    db.prepare(`
      UPDATE nodes SET name=?, hostname=?, ip=?, os=?, platform=?, arch=?, kernel=?,
        cpu_model=?, cpu_cores=?, mem_total=?, swap_total=?, disk_total=?,
        country_code=?, region=?, provider=?, tags=?,
        agent_version=?, boot_time=?, last_seen=?, agent_last_report=?
      WHERE id=?
    `).run(
      info.name ?? info.hostname ?? info.id,
      info.hostname ?? '',
      info.ip ?? '',
      info.os ?? '',
      info.platform ?? 'linux',
      info.arch ?? '',
      info.kernel ?? '',
      info.cpuModel ?? '',
      info.cpuCores ?? 1,
      info.memTotal ?? 0,
      info.swapTotal ?? 0,
      info.diskTotal ?? 0,
      info.countryCode || 'XX',
      info.region ?? '',
      info.provider ?? '',
      JSON.stringify(info.tags ?? []),
      info.agentVersion ?? '',
      info.bootTime ?? now,
      now,
      now,
      info.id,
    );
    return { created: false };
  }

  db.prepare(`
    INSERT INTO nodes (id,name,hostname,ip,country_code,region,provider,os,platform,arch,kernel,
      cpu_model,cpu_cores,mem_total,swap_total,disk_total,price,currency,billing_cycle,expire_at,
      traffic_quota,tags,agent_version,boot_time,created_at,last_seen,secret,source,agent_last_report)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,'USD','monthly',0,?,?,?,?,?,?,'','agent',?)
  `).run(
    info.id,
    info.name ?? info.hostname ?? info.id,
    info.hostname ?? '',
    info.ip ?? '',
    info.countryCode ?? 'XX',
    info.region ?? '',
    info.provider ?? '',
    info.os ?? '',
    info.platform ?? 'linux',
    info.arch ?? '',
    info.kernel ?? '',
    info.cpuModel ?? '',
    info.cpuCores ?? 1,
    info.memTotal ?? 0,
    info.swapTotal ?? 0,
    info.diskTotal ?? 0,
    info.trafficQuota ?? 0,
    JSON.stringify(info.tags ?? []),
    info.agentVersion ?? '',
    info.bootTime ?? now,
    now,
    now,
    now,
  );

  logEvent(info.id, 'info', 'agent', `采集端接入：${info.name ?? info.hostname ?? info.id}`);
  return { created: true };
}

/** 上一次的累计流量，用来算日增量。进程内缓存即可，重启后从库里的最后一条恢复。 */
const lastTotals = new Map<string, { rx: number; tx: number }>();

/**
 * 清空累计值缓存。
 *
 * 只给测试用 —— 用来模拟"面板进程重启"：缓存没了之后必须能从数据库里的
 * 上一条 metrics 续上，否则会把机器的整个累计流量当成一次增量记进当天。
 */
export function resetTotalsCache(): void {
  lastTotals.clear();
}

/**
 * 机器被删除时清掉它留在内存里的痕迹。
 *
 * lastTotals 不清的话，同一个标识日后解除删除、重新接入，第一拍会拿删除前的
 * 累计值去做差：新机器的计数器若恰好比旧值大，那段差额会被当成"今天的流量"
 * 凭空记进账本。库里那一侧没有这个问题 —— metrics 跟着机器一起清掉了。
 */
export function forgetAgentNode(nodeId: string): void {
  lastTotals.delete(nodeId);
  snapshotAgentWarnedAt.delete(nodeId);
}

function previousTotals(nodeId: string): { rx: number; tx: number } | null {
  const cached = lastTotals.get(nodeId);
  if (cached) return cached;
  const row = db
    .prepare('SELECT net_rx_total AS rx, net_tx_total AS tx FROM metrics WHERE node_id=? ORDER BY ts DESC LIMIT 1')
    .get(nodeId) as { rx: number; tx: number } | undefined;
  return row ?? null;
}

export function ingestReport(report: AgentReport, remoteIp: string): void {
  const nodeId = report.nodeId;
  const node = db
    .prepare(
      `SELECT id, name, source, ip, attribution_state, attribution_reason, attribution_detail
       FROM nodes WHERE id=?`,
    )
    .get(nodeId) as
    | {
        id: string;
        name: string;
        source: string;
        ip: string;
        attribution_state: AttributionRecord['state'];
        attribution_reason: string;
        attribution_detail: string;
      }
    | undefined;

  if (!node) {
    // 正常上报不多花这次查询：只有找不到机器时才去看它是不是被删了
    const tomb = deletedNode(nodeId);
    if (tomb) throw new NodeDeletedError(tomb);
    throw new Error(`未知节点 ${nodeId}，请先调用 /api/agent/register`);
  }
  if (node.source !== 'agent') throw new Error(`节点 ${nodeId} 不是采集端节点`);

  const now = Date.now();
  const m = report.metric ?? {};
  const rxTotal = Math.max(0, Math.floor(Number(m.netRxTotal ?? 0)));
  const txTotal = Math.max(0, Math.floor(Number(m.netTxTotal ?? 0)));

  db.exec('BEGIN');
  try {
    db.prepare(`
      INSERT OR REPLACE INTO metrics (node_id,ts,cpu,mem_used,swap_used,disk_used,load1,load5,load15,
        net_rx,net_tx,net_rx_total,net_tx_total,tcp_conns,udp_conns,processes,uptime,temp_c,disk_read,disk_write)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      nodeId, now,
      num(m.cpu), int(m.memUsed), int(m.swapUsed), int(m.diskUsed),
      num(m.load1), num(m.load5), num(m.load15),
      int(m.netRx), int(m.netTx), rxTotal, txTotal,
      int(m.tcpConns), int(m.udpConns), int(m.processes), int(m.uptime),
      m.tempC == null ? null : num(m.tempC),
      int(m.diskRead), int(m.diskWrite),
    );

    // —— 日流量增量
    const prev = previousTotals(nodeId);
    if (prev) {
      // 机器重启后累计值会归零，此时差值为负。这不是"流量减少"，
      // 是计数器重置 —— 当成新起点，本拍不计增量。
      const dRx = rxTotal >= prev.rx ? rxTotal - prev.rx : 0;
      const dTx = txTotal >= prev.tx ? txTotal - prev.tx : 0;
      if (dRx > 0 || dTx > 0) {
        db.prepare(`
          INSERT INTO daily_traffic (node_id,day,rx,tx) VALUES (?,?,?,?)
          ON CONFLICT(node_id,day) DO UPDATE SET rx = rx + excluded.rx, tx = tx + excluded.tx
        `).run(nodeId, nowDay(now), dRx, dTx);
      }
    }
    lastTotals.set(nodeId, { rx: rxTotal, tx: txTotal });

    /*
     * —— 服务归因：累加到当天
     *
     * agent 报的是**自上一拍以来的增量**，所以这里累加而不是覆盖。
     * 旧版是整天覆盖写 conntrack 快照，那样存下来的是"当天最后一刻还活跃的
     * 连接累计了多少"，跟"今天这个服务走了多少"是两码事 —— 实测只有 4%。
     *
     * conns 取较大值：它是"同时有多少条连接"，累加的话一天下来能有几十万。
     * 端口和 PID 取并集：一次上报只看得见那一拍活跃的几个，直接覆盖会让
     * 界面上的端口列表每隔两秒跳一次。
     */
    /*
     * 老 agent 的归因数据必须丢掉，不能累加。
     *
     * 0.1.0 报的是 conntrack 的**当前快照**：一条挂了三天的长连接，它那 60 GB
     * 会出现在每一拍里。按累加口径收下来，两秒一次、一天四万多拍，
     * 排行榜上会长出几十 TB —— 一个一眼假、却又足以让人对整个面板失去信任的数字。
     *
     * 宁可那张排行榜是空的：空的会让人去查为什么，假的不会。
     */
    const deltaMode = report.attributionDelta === true;
    const hasDetail = Boolean(report.services?.length || report.peers?.length);
    if (!deltaMode && hasDetail) {
      warnSnapshotAgent(nodeId, now);
    }
    recordAttribution(node, attributionRecordOf(report, node, deltaMode, hasDetail), deltaMode && hasDetail, now);

    if (deltaMode && report.services?.length) {
      const day = nowDay(now);
      const ins = db.prepare(`
        INSERT INTO service_traffic (node_id,day,service,category,rx,tx,conns,ports,pids)
        VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(node_id,day,service) DO UPDATE SET
          category = excluded.category,
          rx       = rx + excluded.rx,
          tx       = tx + excluded.tx,
          conns    = MAX(conns, excluded.conns),
          ports    = ?,
          pids     = ?
      `);
      const prior = priorLists(
        'SELECT service AS k, ports, pids FROM service_traffic WHERE node_id=? AND day=?',
        nodeId, day,
      );
      for (const s of report.services.slice(0, 60)) {
        const name = String(s.service).slice(0, 64);
        const was = prior.get(name);
        const ports = JSON.stringify(mergeInts(was?.ports, s.ports, 8));
        const pids = JSON.stringify(mergeInts(was?.pids, s.pids, 6));
        ins.run(
          nodeId, day, name, s.category ?? 'other',
          int(s.rx), int(s.tx), int(s.conns),
          ports, pids,
          ports, pids,
        );
      }
    }

    /*
     * —— 对端流量：同样累加，同样按天分桶
     *
     * 威胁分取当天见过的最高分：一个地址上午扫过端口、下午安静下来，
     * 不该因为最后一拍很干净就把那次扫描从记录里抹掉。
     */
    if (deltaMode && report.peers?.length) {
      const day = nowDay(now);
      const ins = db.prepare(`
        INSERT INTO peer_traffic (node_id,day,ip,rx,tx,conns,country_code,asn,org,threat_score,threat_reasons,ports,first_seen,last_seen)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(node_id,day,ip) DO UPDATE SET
          rx        = rx + excluded.rx,
          tx        = tx + excluded.tx,
          conns     = MAX(conns, excluded.conns),
          ports     = ?,
          last_seen = excluded.last_seen,
          threat_score   = MAX(threat_score, excluded.threat_score),
          threat_reasons = CASE WHEN excluded.threat_score >= threat_score
                                THEN excluded.threat_reasons ELSE threat_reasons END
      `);
      const prior = priorLists(
        'SELECT ip AS k, ports FROM peer_traffic WHERE node_id=? AND day=?',
        nodeId, day,
      );
      for (const p of report.peers.slice(0, 200)) {
        const ip = String(p.ip).slice(0, 45);
        const scored = scorePeer(p);
        const ports = JSON.stringify(mergeInts(prior.get(ip)?.ports, p.ports, 8));
        ins.run(
          nodeId, day, ip, int(p.rx), int(p.tx), int(p.conns),
          'XX', 0, '',
          scored.score, JSON.stringify(scored.reasons),
          ports, now, now,
          ports,
        );
      }
    }

    // 注意用单引号：SQLite 里 "" 是标识符（会被当成列名），'' 才是空字符串。
    // 另外来源地址只在它像个公网地址时才用 —— agent 和面板同机时走回环，
    // 拿 127.0.0.1 当机器 IP 写进去，面板上就会显示一台"127.0.0.*"的机器。
    const usableIp = isRoutableIp(remoteIp) ? remoteIp : '';
    db.prepare("UPDATE nodes SET last_seen=?, agent_last_report=?, ip=COALESCE(NULLIF(ip,''),?) WHERE id=?")
      .run(now, now, usableIp, nodeId);

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** 这一拍说明了什么。 */
function attributionRecordOf(
  report: AgentReport,
  node: { attribution_state: AttributionRecord['state']; attribution_reason: string },
  deltaMode: boolean,
  hasDetail: boolean,
): AttributionRecord {
  if (!deltaMode && hasDetail) return { state: 'unavailable', reason: 'agent_snapshot', detail: '' };
  // 老采集端空闲的那几拍不带明细，这时不能把"数据被丢弃"的结论抹掉，
  // 否则状态会在两个值之间来回跳。换了版本之后由注册那一步清零
  if (!deltaMode && !report.attribution && node.attribution_reason === 'agent_snapshot') {
    return { state: node.attribution_state, reason: node.attribution_reason, detail: '' };
  }
  return parseAttributionReport(report.attribution);
}

/**
 * 记下这台机器的归因状态。
 *
 * 只在变化时写库、发事件：上报是三秒一次，每次都写同样的几个字毫无意义。
 * attribution_data_at 例外，它要跟着数据走，但也只精确到分钟 —— 它只用来回答
 * "近一天有没有收到过归因数据"。
 */
function recordAttribution(
  node: {
    id: string;
    name: string;
    attribution_state: AttributionRecord['state'];
    attribution_reason: string;
    attribution_detail: string;
  },
  next: AttributionRecord,
  gotData: boolean,
  now: number,
): void {
  if (gotData) {
    db.prepare('UPDATE nodes SET attribution_data_at=? WHERE id=? AND attribution_data_at < ?').run(
      now,
      node.id,
      now - 60_000,
    );
  }

  const same = node.attribution_state === next.state && node.attribution_reason === next.reason;
  if (same && node.attribution_detail === next.detail) return;
  if (same) {
    // 原因没变、只是附带的原文变了（比如连接数），不算一次新的状态
    db.prepare('UPDATE nodes SET attribution_detail=? WHERE id=?').run(next.detail, node.id);
    return;
  }

  db.prepare(
    `UPDATE nodes SET attribution_state=?, attribution_reason=?, attribution_detail=?, attribution_since=?
     WHERE id=?`,
  ).run(next.state, next.reason, next.detail, now, node.id);

  // no_counters 是打开开关之后必经的几分钟，会自己好，不值得占一条事件
  if (next.state === 'unavailable' && next.reason !== 'no_counters' && next.reason !== 'agent_snapshot') {
    logEvent(node.id, 'warn', 'agent', `${node.name} 的流量归因不可用：${reasonText(next.reason).title}`);
  } else if (next.state === 'ok' && node.attribution_state === 'unavailable') {
    logEvent(node.id, 'info', 'agent', `${node.name} 的流量归因已恢复`);
  }
}

/**
 * 真实对端的威胁评分。
 *
 * 拿不到 ASN 和情报库，只能靠行为特征判断，所以判定比模拟数据保守 ——
 * 宁可少报，也不要因为一条误判让人去封掉正常用户。
 */
function scorePeer(p: AgentPeerTraffic): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;

  const bytes = p.rx + p.tx;
  const perConn = p.conns > 0 ? bytes / p.conns : Infinity;
  const ports = p.ports ?? [];

  if (p.conns >= 200 && perConn < 2048) {
    score += 45;
    reasons.push(`${p.conns} 条连接但每条平均只有 ${Math.round(perConn)} 字节，像是在反复试探`);
  } else if (p.conns >= 60 && perConn < 8192) {
    score += 22;
    reasons.push(`连接数偏多（${p.conns}）而流量很小`);
  }

  const sensitive = ports.filter((x) => [22, 3389, 5900, 3306, 5432, 6379, 27017, 9200].includes(x));
  if (sensitive.length > 0) {
    score += 20;
    reasons.push(`触碰了远程登录或数据库端口：${sensitive.join(', ')}`);
  }

  if (ports.length >= 6) {
    score += 15;
    reasons.push(`短时间内接触了 ${ports.length} 个不同端口，符合扫描特征`);
  }

  return { score: Math.min(99, score), reasons };
}

/**
 * 提示某台机器的 agent 还在报快照。
 *
 * 上报是两秒一次，不节流的话事件流会被同一句话填满，反而没人看得见。
 * 只记在内存里：面板重启后再提醒一次是可以接受的，为此加张表不值得。
 */
const snapshotAgentWarnedAt = new Map<string, number>();
const SNAPSHOT_WARN_INTERVAL = 6 * 3600_000;

function warnSnapshotAgent(nodeId: string, now: number): void {
  const last = snapshotAgentWarnedAt.get(nodeId) ?? 0;
  if (now - last < SNAPSHOT_WARN_INTERVAL) return;
  snapshotAgentWarnedAt.set(nodeId, now);
  logEvent(
    nodeId,
    'warn',
    'agent',
    '采集端版本过旧，流量归因已暂停统计：它报的是连接快照而非增量，累加会得出严重偏高的数字。升级到 0.3.0 即可恢复。',
  );
}

/**
 * 取当天已经记下的端口/PID 列表，用来跟这一拍的并起来。
 *
 * 累加模式下每拍只看得见那一瞬间活跃的端口，直接覆盖的话，
 * 界面上「nginx · 端口 80, 443, 32990…」这一串会每两秒变一次样。
 * 一次上报最多读 60（服务）或 200（对端）行，都是主键前缀命中。
 */
function priorLists(
  sql: string,
  nodeId: string,
  day: string,
): Map<string, { ports: number[]; pids: number[] }> {
  const out = new Map<string, { ports: number[]; pids: number[] }>();
  const rows = db.prepare(sql).all(nodeId, day) as Array<{
    k: string;
    ports?: string;
    pids?: string;
  }>;
  for (const r of rows) {
    out.set(r.k, { ports: parseIntList(r.ports), pids: parseIntList(r.pids) });
  }
  return out;
}

function parseIntList(raw: unknown): number[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((n) => Number.isInteger(n)) : [];
  } catch {
    // 早期版本写进去的脏数据不该让整次上报失败
    return [];
  }
}

/** 两个整数列表求并集，排序去重后截到 limit 个。 */
function mergeInts(a: number[] | undefined, b: number[] | undefined, limit: number): number[] {
  const set = new Set<number>();
  for (const v of a ?? []) set.add(v);
  for (const v of b ?? []) if (Number.isInteger(v)) set.add(v);
  return [...set].sort((x, y) => x - y).slice(0, limit);
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function int(v: unknown): number {
  return Math.max(0, Math.floor(num(v)));
}

/** 采集端节点的 id 列表，模拟器要跳过它们。 */
export function agentNodeIds(): Set<string> {
  const rows = db.prepare("SELECT id FROM nodes WHERE source='agent'").all() as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

/** 超过阈值没上报的采集端节点会被判定离线，由 store 的在线判定统一处理。 */
export function staleAgentNodes(thresholdMs = 60_000): string[] {
  const cutoff = Date.now() - thresholdMs;
  const rows = db
    .prepare("SELECT id FROM nodes WHERE source='agent' AND agent_last_report < ?")
    .all(cutoff) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}
