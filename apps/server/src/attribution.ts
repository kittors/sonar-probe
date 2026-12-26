/**
 * 流量归因的可用性。
 *
 * 归因坏掉时的样子和"这台机器很闲"一模一样：排行榜是空的，没有报错。
 * 早先面板就是这么静默了几个月 —— 七台机器里六台没有归因，而界面上没有任何一处说过。
 *
 * 采集端每次上报都带一个判断结果（agent/attribution_status.go），这里把原因代码翻译成
 * 人能照着做的话。文案放在服务端而不是采集端：改一句话不该要求所有机器重新部署。
 * 原因代码两边必须一致，attribution.test.ts 会拿 Go 源码逐个核对。
 */

/** 从这个版本起采集端每次上报都会说明归因能不能用。 */
export const ATTRIBUTION_REPORT_SINCE = '0.3.0';

/** 多久以内收到过归因数据，才能替一个不会自述的老采集端判定"它是好的"。 */
const RECENT_DATA_MS = 24 * 3600_000;

export type AttributionReason =
  // —— 采集端报上来的
  | 'module_missing'
  | 'no_procfs'
  | 'no_permission'
  | 'read_failed'
  | 'acct_off'
  | 'not_tracking'
  | 'no_counters'
  | 'unsupported_os'
  // —— 面板自己判断的：采集端太旧，说不出原因
  | 'agent_snapshot'
  | 'agent_outdated';

export interface AttributionInfo {
  /**
   * ok = 正在归因；unavailable = 采集端明确说了不可用；
   * unknown = 采集端太旧说不清，但近一天确实一条归因数据都没有。
   */
  state: 'ok' | 'unavailable' | 'unknown';
  reason: AttributionReason | '';
  /** 一句话原因，卡片的提示里直接用 */
  title: string;
  /** 为什么会这样、怎么办 */
  hint: string;
  /** 要在那台机器上以 root 执行的命令。没有现成命令可用时为空 */
  commands: string[];
  /** 采集端附带的原始报错，排查用 */
  detail: string;
  /** 从什么时候开始是这个状态。0 = 不知道 */
  since: number;
}

/*
 * 打开字节计数并让它重启后仍然生效。
 *
 * 顺序是有讲究的：开关属于 nf_conntrack 模块，模块没加载时它不存在。
 * 只写 sysctl.d 的话，开机应用配置那一刻模块还没起来，这一行会被静默忽略 ——
 * 于是"装的时候好好的，重启一次就没了"。
 */
const ENABLE_ACCT = [
  'echo nf_conntrack > /etc/modules-load.d/sonar-conntrack.conf',
  "echo 'net.netfilter.nf_conntrack_acct = 1' > /etc/sysctl.d/99-sonar-conntrack.conf",
  'modprobe nf_conntrack && sysctl -w net.netfilter.nf_conntrack_acct=1',
];

const REASONS: Record<AttributionReason, { title: string; hint: string; commands?: string[] }> = {
  module_missing: {
    title: '内核没有加载 nf_conntrack',
    hint: '归因靠内核的连接跟踪表，模块没加载就没有这张表。下面的命令会加载它、打开字节计数，并写进开机配置。',
    commands: ENABLE_ACCT,
  },
  acct_off: {
    title: '内核的连接字节计数没开',
    hint:
      '连接都在表里，但 nf_conntrack_acct 是 0，一个字节都没记。多半是重启后开关没有恢复。' +
      '下面的命令会打开它并写进开机配置；已有的连接不会补上计数，新建立的连接才有。',
    commands: ENABLE_ACCT,
  },
  not_tracking: {
    title: '内核没有在跟踪连接',
    hint:
      '连接跟踪表是空的：没有任何防火墙规则引用它时，内核不会记录连接。' +
      '在那台机器上重跑一次采集端安装脚本，它会加一条只计数、不拦截的规则。',
  },
  no_counters: {
    title: '字节计数刚打开，还没有可用的连接',
    hint: '内核只给新建立的连接配计数器，已有的长连接要等它们重连。通常几分钟内会自己恢复，不需要操作。',
  },
  no_procfs: {
    title: '内核没有提供连接表接口',
    hint:
      '这个内核编译时没有打开 /proc/net/nf_conntrack（Ubuntu 自带的内核默认如此），采集端目前只会从那里读。' +
      '这不是改配置能补上的，基础指标不受影响。',
  },
  no_permission: {
    title: '采集端没有权限读取连接表',
    hint: '/proc/net/nf_conntrack 只有 root 能读。检查 sonar-agent 服务是不是以 root 运行。',
  },
  read_failed: {
    title: '读取连接表失败',
    hint: '采集端打不开 /proc/net/nf_conntrack，系统给出的错误见下方。',
  },
  unsupported_os: {
    title: '这个系统不支持流量归因',
    hint: '归因依赖 Linux 的连接跟踪，其他系统上只有基础指标。',
  },
  agent_snapshot: {
    title: '采集端版本过旧，归因数据被丢弃',
    hint:
      '它报的是连接快照而不是增量，累加起来会得出高出几个数量级的数字，所以面板没有收。' +
      `升级到 ${ATTRIBUTION_REPORT_SINCE} 即可恢复。`,
  },
  agent_outdated: {
    title: '没有归因数据，采集端太旧说不出原因',
    hint:
      '最近一天没有收到这台机器的任何归因数据。这个版本的采集端还不会上报原因，' +
      `升级到 ${ATTRIBUTION_REPORT_SINCE} 之后这里会写明具体卡在哪一步。`,
  },
};

/** 采集端会报的那几种。面板自己判断的两种不在里面，采集端报上来也不认。 */
export const AGENT_REASONS = [
  'module_missing',
  'no_procfs',
  'no_permission',
  'read_failed',
  'acct_off',
  'not_tracking',
  'no_counters',
  'unsupported_os',
] as const satisfies readonly AttributionReason[];

const AGENT_REASON_SET = new Set<string>(AGENT_REASONS);

/** 存进 nodes 表的那几列。state 为空串表示采集端没说（0.3.0 之前的版本）。 */
export interface AttributionRecord {
  state: '' | 'ok' | 'unavailable';
  reason: string;
  detail: string;
}

/** 把采集端报上来的内容收敛成可以入库的形式。 */
export function parseAttributionReport(raw: unknown): AttributionRecord {
  if (!raw || typeof raw !== 'object') return { state: '', reason: '', detail: '' };
  const r = raw as { ok?: unknown; reason?: unknown; detail?: unknown };
  if (r.ok === true) return { state: 'ok', reason: '', detail: '' };
  // 比面板新的采集端可能带来不认识的原因。归因确实坏了，这一点不能丢，
  // 所以归到"读取失败"，原代码留在 detail 里
  const code = String(r.reason ?? '').slice(0, 40);
  const known = AGENT_REASON_SET.has(code);
  const detail = String(r.detail ?? '').slice(0, 300);
  return {
    state: 'unavailable',
    reason: known ? code : 'read_failed',
    detail: known ? detail : [code, detail].filter(Boolean).join('：'),
  };
}

export function reasonText(reason: string): { title: string; hint: string; commands: string[] } {
  const r = REASONS[reason as AttributionReason] ?? REASONS.read_failed;
  return { title: r.title, hint: r.hint, commands: r.commands ?? [] };
}

/**
 * 一台机器现在的归因状态。
 *
 * 返回 null 表示没有资格下结论：从来没报过数据的机器，或者演示用的虚构机器。
 */
export function attributionOf(
  node: {
    source: string;
    state: string;
    reason: string;
    detail: string;
    since: number;
    /** 最近一次收到非空归因数据的时刻 */
    dataAt: number;
    agentLastReport: number;
  },
  now = Date.now(),
): AttributionInfo | null {
  const make = (state: AttributionInfo['state'], reason: AttributionReason | ''): AttributionInfo => ({
    state,
    reason,
    ...(reason ? reasonText(reason) : { title: '', hint: '', commands: [] }),
    detail: node.detail,
    since: node.since,
  });

  if (node.state === 'ok') return make('ok', '');
  if (node.state === 'unavailable') return make('unavailable', node.reason as AttributionReason);

  if (node.source !== 'agent' || node.agentLastReport <= 0) return null;
  // 以最后一次上报为准，不以现在为准：离线三天的机器不是"归因坏了"
  const ref = Math.min(now, node.agentLastReport);
  if (node.dataAt > 0 && ref - node.dataAt < RECENT_DATA_MS) return make('ok', '');
  return make('unknown', 'agent_outdated');
}
