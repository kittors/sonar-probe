/**
 * Sonar 数据契约
 *
 * 这份类型是面板、采集端、前端三方共同遵守的协议。
 * 服务端有一份镜像副本：apps/server/src/types.ts —— 改动时两边都要动。
 */

import type { PublicSettings } from './settings';

export type NodeStatus = 'online' | 'offline' | 'warning';

/** 机器的静态画像，agent 注册时上报一次，之后很少变。 */
export interface NodeInfo {
  id: string;
  name: string;
  hostname: string;
  /** 面板展示用的公网 IP，已做打码处理的原始值由前端决定是否遮蔽 */
  ip: string;
  countryCode: string;
  region: string;
  provider: string;
  os: string;
  platform: string;
  arch: string;
  kernel: string;
  cpuModel: string;
  cpuCores: number;
  memTotal: number;
  swapTotal: number;
  diskTotal: number;
  /** 计费与到期，用于卡片上的续费提醒 */
  price: number;
  currency: string;
  billingCycle: 'monthly' | 'quarterly' | 'yearly';
  expireAt: number;
  /** 月流量配额，单位 byte；0 表示不限量 */
  trafficQuota: number;
  /** 服务商控制台地址，空串表示没填。只会是 http/https */
  panelUrl: string;
  /** 流量周期从每月几号重置，1-31；0 表示按自然月 */
  billingDay: number;
  tags: string[];
  agentVersion: string;
  bootTime: number;
  createdAt: number;
}

/** 一次采样的实时指标，agent 每 N 秒推一条。 */
export interface Metric {
  nodeId: string;
  ts: number;
  cpu: number;
  memUsed: number;
  swapUsed: number;
  diskUsed: number;
  load1: number;
  load5: number;
  load15: number;
  /** 瞬时速率，byte/s */
  netRx: number;
  netTx: number;
  /** 开机以来累计，byte */
  netRxTotal: number;
  netTxTotal: number;
  tcpConns: number;
  udpConns: number;
  processes: number;
  uptime: number;
  /** 摄氏度，取不到时为 null */
  tempC: number | null;
  /** 磁盘 IO，byte/s */
  diskRead: number;
  diskWrite: number;
}

/**
 * 曲线上的一个点。
 *
 * 短区间直接是原始采样；7 天和 30 天是降采样后的桶：ts 是桶的起点，
 * 各项是均值，peak 是桶内峰值。累计流量、开机时长这类只增的计数做平均没有意义，不给。
 */
export interface MetricPoint extends Omit<Metric, 'netRxTotal' | 'netTxTotal' | 'uptime'> {
  peak?: {
    cpu: number;
    load1: number;
    memUsed: number;
    netRx: number;
    netTx: number;
    diskRead: number;
    diskWrite: number;
  };
}

/**
 * 流量归因能不能用。
 *
 * 归因坏掉时排行榜只是空的，和"这台机器很闲"没有区别，所以单独说出来。
 */
export interface AttributionInfo {
  /** unknown = 采集端太旧说不出原因，但近一天确实没有任何归因数据 */
  state: 'ok' | 'unavailable' | 'unknown';
  /** 原因代码，正常时为空串 */
  reason: string;
  title: string;
  hint: string;
  /** 要在那台机器上以 root 执行的命令，没有现成命令时为空 */
  commands: string[];
  /** 采集端附带的原始报错 */
  detail: string;
  /** 从什么时候开始是这个状态，0 = 不知道 */
  since: number;
}

/** 按近几天速度推算的配额用量。 */
export interface TrafficForecast {
  /**
   * insufficient = 数据不足一天；ok = 够用到周期结束；
   * over = 周期结束前会用完；exceeded = 已经超了。
   */
  state: 'insufficient' | 'ok' | 'over' | 'exceeded';
  /** 近几天平均每天用多少字节 */
  perDay: number;
  /** 按这个速度，周期结束时一共会用多少 */
  projected: number;
  /** 预计哪天用完，面板时区的 YYYY-MM-DD。不会用完时为空串 */
  exhaustDay: string;
  /** 预计用完的时刻，0 = 不会在本周期内用完 */
  exhaustAt: number;
}

/** 节点当前状态 = 静态画像 + 最新一条指标 + 在线判定。 */
export interface NodeState extends NodeInfo {
  status: NodeStatus;
  lastSeen: number;
  metric: Metric | null;
  /** 最近 N 个采样点的 CPU，供卡片上的迷你折线用 */
  cpuTrend: number[];
  netTrend: Array<{ rx: number; tx: number }>;
  /** 本流量周期已用（实测 + 人工校准） */
  trafficUsed: number;
  /** 周期内实测累计，不含校准。编辑时拿它对照 */
  trafficMeasured: number;
  /** 当前生效的校准差额，可正可负；0 表示没校准过 */
  trafficOffset: number;
  /** 本流量周期起止，YYYY-MM-DD，左闭右开 */
  cycleStart: string;
  cycleEnd: string;
  /** 配额用量预测。不限量的机器为 null */
  forecast: TrafficForecast | null;
  /** 归因状态。null = 没有资格下结论（没报过数据），或者没有查看归因的权限 */
  attribution: AttributionInfo | null;
}

/** 按服务/进程聚合的流量归因。 */
export interface ServiceTraffic {
  nodeId: string;
  service: string;
  /**
   * 归类：反代、数据库、容器、备份… 用于配色和图标。
   * closed 是特殊的一档：连接已经关闭、归属查不到了，不是某个真实存在的服务。
   */
  category: 'web' | 'database' | 'container' | 'transfer' | 'system' | 'app' | 'other' | 'closed';
  rx: number;
  tx: number;
  conns: number;
  /** 主要监听/连出端口 */
  ports: number[];
  pids: number[];
}

/** 按对端 IP 聚合的流量，是拉黑决策的依据。 */
export interface PeerTraffic {
  nodeId: string;
  ip: string;
  rx: number;
  tx: number;
  conns: number;
  countryCode: string;
  asn: number;
  org: string;
  /** 0-100，越高越可疑 */
  threatScore: number;
  /** 触发高分的原因，直接展示给人看 */
  threatReasons: string[];
  ports: number[];
  firstSeen: number;
  lastSeen: number;
  blocked: boolean;
}

/** 一天的流量总量，用于详情页的流量柱状图。 */
export interface DailyTraffic {
  nodeId: string;
  /** YYYY-MM-DD */
  day: string;
  rx: number;
  tx: number;
}

export type BlockMode = 'dry-run' | 'enforced';
export type BlockState = 'pending' | 'active' | 'expired' | 'removed' | 'failed';

/** 一条封禁记录。 */
export interface BlockRule {
  id: string;
  nodeId: string;
  /** 单 IP 或 CIDR */
  target: string;
  reason: string;
  mode: BlockMode;
  state: BlockState;
  /** 将要执行（或已执行）的防火墙命令，落库存证 */
  commands: string[];
  createdAt: number;
  /** 0 表示永久 */
  expiresAt: number;
  operator: string;
  /** agent 执行后的回执 */
  result: string | null;
}

/** 拉黑前的预检结果 —— 决定这个 IP 到底能不能封。 */
export interface BlockPreflight {
  allowed: boolean;
  target: string;
  mode: BlockMode;
  commands: string[];
  /** 阻止执行的硬性原因 */
  blockers: string[];
  /** 不阻止但需要人看一眼的提醒 */
  warnings: string[];
  /** 命中的白名单条目 */
  matchedGuards: string[];
}

// ————————————————————————————————————————————————————————
// SSH
// ————————————————————————————————————————————————————————

/** 一把登记在册的公钥。私钥永远不经过面板。 */
export interface SshKey {
  id: string;
  ownerUserId: string;
  ownerName: string;
  label: string;
  keyType: string;
  /** 公钥原文。生成命令时要用，所以这一份必须存 */
  publicKey: string;
  fingerprint: string;
  bits: number;
  /** manual = 手工粘贴，github = 从 github.com/<login>.keys 导入 */
  source: 'manual' | 'github';
  createdAt: number;
  lastUsedAt: number;
  disabled: boolean;
  /** 这把钥匙目前开着几台机器 */
  grantCount: number;
}

export type GrantState = 'pending' | 'active' | 'drifted' | 'revoked' | 'failed';
export type GrantRequestState = 'pending_approval' | 'approved' | 'rejected';

/** 一条授权：谁的哪把钥匙，开哪台机器的哪个账号。 */
export interface SshGrant {
  id: string;
  nodeId: string;
  nodeName: string;
  keyId: string;
  keyFingerprint: string;
  keyLabel: string;
  ownerUserId: string;
  ownerName: string;
  remoteUser: string;
  state: GrantState;
  requestState: GrantRequestState;
  /** 0 表示永久 */
  expiresAt: number;
  method: 'command' | 'agent';
  requestedBy: string;
  grantedBy: string;
  grantedAt: number;
  approvedBy: string;
  approvedAt: number;
  rejectReason: string;
  /** 机器实况里第一次看到它的时刻。只有它非零才算真的生效 */
  appliedAt: number;
  revokedBy: string;
  revokedAt: number;
  note: string;
}

/** 一台机器怎么连。前半段人可以改，后半段由 agent 上报。 */
export interface SshEndpoint {
  nodeId: string;
  nodeName: string;
  alias: string;
  /** 空串表示回落到 nodes.ip */
  hostname: string;
  /** 实际生效的地址，已处理过回落 */
  effectiveHostname: string;
  port: number;
  defaultUser: string;
  proxyJump: string;
  identityFile: string;
  // —— agent 上报，只读
  hostKeys: Array<{ type: string; blob: string; fingerprint: string }>;
  sshdVersion: string;
  sshdPort: number;
  /** null 表示采不到 */
  passwordAuth: boolean | null;
  permitRootLogin: string;
  observedAt: number;
  /** 实况是不是已经过期到不能用来做删除决策 */
  factsStale: boolean;
}

/**
 * 对账：面板记录 vs 机器实况。
 *
 * unmanaged 那一格是这整套东西最有价值的部分 —— 它回答"这台机器上有几把
 * 我不知道来路的钥匙"，而今天没有任何工具会告诉你这件事。
 */
export interface SshDrift {
  nodeId: string;
  nodeName: string;
  remoteUser: string;
  fingerprint: string;
  keyType: string;
  comment: string;
  /** managed = 带 sonar: 前缀，是我们装的 */
  managed: boolean;
  /** 面板认不认识这把钥匙 */
  known: boolean;
  ownerName: string;
  seenAt: number;
}

/** 授权/撤销前的预检结果，形态与封禁那边一致。 */
export interface SshPreflightResult {
  allowed: boolean;
  blockers: string[];
  warnings: string[];
  /** 将要执行的命令，落库存证并展示给人看 */
  commands: string[];
}

/**
 * 删除一台机器之前的影响评估。
 *
 * 封禁目标和授权明细按查看权限裁剪：没有 block:view / ssh:audit 的人
 * 拿到的那几个字段是空串，条数照常 —— 渲染时用 can() 决定显示明细还是只报数。
 */
export interface NodeDeletionImpact {
  id: string;
  name: string;
  source: 'agent' | 'sim';
  createdAt: number;
  lastReport: number;
  /** 采集端此刻还在上报，删掉之后它会一直被拒绝，得有人去机器上停掉 */
  agentActive: boolean;
  history: {
    metricSamples: number;
    trafficDays: number;
    firstTrafficDay: string | null;
    attributionRows: number;
    trafficRules: number;
    pendingCommands: number;
  };
  /** 留在机器防火墙里、删除之后面板再也解不开的封禁。expiresAt 为 0 表示永久 */
  activeBlocks: Array<{ id: string; target: string; expiresAt: number }>;
  /** 可能还留在机器上的公钥 */
  liveGrants: Array<{
    id: string;
    ownerName: string;
    keyLabel: string;
    fingerprint: string;
    remoteUser: string;
    state: 'pending' | 'active';
    expiresAt: number;
  }>;
}

/** 删除过的机器标识。拿它去装 agent 会被面板拒绝，直到有人允许它重新接入 */
export interface DeletedNode {
  id: string;
  name: string;
  deletedAt: number;
  deletedBy: string;
  /** 删除之后那台机器的采集端最近一次来敲门的时刻，0 = 没回来过 */
  lastAttempt: number;
}

export interface EventLog {
  id: string;
  nodeId: string | null;
  level: 'info' | 'warn' | 'error';
  kind: string;
  message: string;
  ts: number;
}

/** WebSocket 下行消息。 */
export type ServerMessage =
  | { type: 'snapshot'; nodes: NodeState[]; ts: number }
  | { type: 'tick'; nodes: NodeState[]; ts: number }
  | { type: 'event'; event: EventLog }
  | { type: 'block'; rule: BlockRule }
  // 展示口径。管理员改设置时推给所有在线的人，让全站数字同时换口径
  | { type: 'settings'; settings: PublicSettings }
  /**
   * 你的权限刚刚被改了，去重新拉一次 /api/me。
   *
   * 只推一个信号、不带新权限：改动可能是"停用账号"，那时该发生的是登出，
   * 而不是收到一份空权限继续留在页面上。让前端走一次正常的 /api/me，
   * 登出、降权、提权三种结果就都由同一条已有的路径处理了。
   */
  | { type: 'auth-refresh' };
