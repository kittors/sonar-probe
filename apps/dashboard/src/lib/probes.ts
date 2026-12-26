import type { AgentProbeState, ProbeKind, SiteView } from './api';

/** 线路、网站这几处共用的说法。同一个数在概览、详情、管理页里写法要一样 */

export const PROBE_KIND_LABEL: Record<ProbeKind, string> = { icmp: 'Ping', tcp: 'TCP', http: '网址' };

export function msText(ms: number | null | undefined): string {
  if (ms == null) return '—';
  return `${ms < 100 ? Number(ms.toFixed(1)) : Math.round(ms)} ms`;
}

export function lossText(loss: number | null | undefined): string {
  return loss == null ? '—' : `${Number(loss.toFixed(1))}%`;
}

/** 丢一两个包很平常，5% 起才值得多看一眼，20% 已经能感觉到卡 */
export function lossTone(loss: number | null): string | undefined {
  if (loss == null || loss < 5) return undefined;
  return loss >= 20 ? 'var(--color-danger)' : 'var(--color-warn)';
}

export function intervalText(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  return seconds < 3600 ? `${seconds / 60} 分钟` : `${seconds / 3600} 小时`;
}

/** 采集端为什么没在测，以及怎么办。ready 时没有 */
export const AGENT_STATE_NOTE: Record<Exclude<AgentProbeState, 'ready'>, { short: string; title: string; hint: string }> = {
  too_old: {
    short: '采集端太旧',
    title: '采集端版本太旧，还不会测线路',
    hint: '要 0.4.0 或更新的版本。在那台机器上重新跑一遍接入命令就会升级，标识和历史都不变。',
  },
  off: {
    short: '探测已关',
    title: '这台机器关掉了探测',
    hint: '采集端启动时带了 -probes=false（或者 SONAR_PROBES=off）。去掉它再重启采集端就会开始测。',
  },
  no_secret: {
    short: '缺机器密钥',
    title: '采集端没有自己的机器密钥，面板不会给它派任务',
    hint: '密钥在注册时换发，保存在 /var/lib/sonar/agent.secret。在那台机器上重新跑一遍接入命令就会补上。',
  },
};

export const SITE_STATE: Record<SiteView['state'], { text: string; tone: 'ok' | 'warn' | 'danger' | 'idle' }> = {
  up: { text: '正常', tone: 'ok' },
  // 一次失败可能只是抖了一下，等下一轮确认，不急着标红
  shaky: { text: '待确认', tone: 'warn' },
  down: { text: '打不开', tone: 'danger' },
  pending: { text: '还没测', tone: 'idle' },
};

/** 证书还剩多久。null = 不是 https，或者还没拿到证书 */
export function certLeft(expiresAt: number): { text: string; color?: string } | null {
  if (!expiresAt) return null;
  // 和告警一样往上取整，不然同一张证书列表说 5 天、告警说 6 天
  const days = Math.ceil((expiresAt - Date.now()) / 86_400_000);
  if (days <= 0) return { text: '已过期', color: 'var(--color-danger)' };
  // 14 天和 3 天对应告警发出的档位
  const color = days <= 3 ? 'var(--color-danger)' : days <= 14 ? 'var(--color-warn)' : undefined;
  return { text: `${days} 天`, color };
}
