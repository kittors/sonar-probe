import { useEffect } from 'react';

import { api, type SiteView } from '../lib/api';
import { useAuth } from '../lib/auth';
import { ago, safeUrl } from '../lib/format';
import { useAsync } from '../lib/live';
import { certLeft, msText, SITE_STATE } from '../lib/probes';
import { Tooltip } from './Tooltip';
import { Badge } from './ui';

/**
 * 概览页的「网站」：每个网址现在打不打得开、证书还剩多久。
 *
 * 一个网址都没配时整块不出现。它不是每个人都用得上的功能，
 * 摆一个空框在首页上只是占地方，入口在管理后台里。
 */

const COLS =
  'minmax(200px, 2fr) minmax(150px, 1.5fr) minmax(80px, 0.7fr) minmax(90px, 0.7fr) minmax(90px, 0.7fr) minmax(90px, 0.7fr)';

/** 要人处理的排前面 */
const RANK: Record<SiteView['state'], number> = { down: 0, shaky: 1, up: 2, pending: 3 };

export function SiteList() {
  const { can } = useAuth();
  const allowed = can('probe:view');
  const sites = useAsync(() => (allowed ? api.sites() : Promise.resolve([])), [allowed]);

  const { reload } = sites;
  useEffect(() => {
    if (!allowed) return;
    const t = setInterval(reload, 30_000);
    return () => clearInterval(t);
  }, [allowed, reload]);

  const list = [...(sites.data ?? [])].sort((a, b) => RANK[a.state] - RANK[b.state]);
  if (list.length === 0) return null;

  const down = list.filter((s) => s.state === 'down').length;
  return (
    <section className="ds-sec ds-fade-in">
      <div className="ds-sec-head">
        <div>
          <h2 className="ds-sec-title">网站</h2>
          <p className="ds-sec-desc">
            由面板所在的机器定时打开
            {down > 0 ? `，${down} 个打不开` : ''}
          </p>
        </div>
      </div>
      <div style={{ '--cols': COLS } as React.CSSProperties}>
        <div className="ds-rows-head" aria-hidden="true">
          <span>网站</span>
          <span>状态</span>
          <span>响应</span>
          <span>24 小时可用</span>
          <span>30 天可用</span>
          <span>证书剩余</span>
        </div>
        {list.map((s) => (
          <SiteRow key={s.id} site={s} />
        ))}
      </div>
    </section>
  );
}

function SiteRow({ site: s }: { site: SiteView }) {
  const state = SITE_STATE[s.state];
  const cert = certLeft(s.certExpiresAt);
  const href = safeUrl(s.url);
  const mono = 'ds-mono ds-text-body-sm';

  return (
    <div className="ds-rows-row">
      <span>
        <span className="ds-text-body-sm" style={{ fontWeight: 500, color: 'var(--ds-text-primary)' }}>
          {s.name}
        </span>
        {/* 没有管理权限的人拿不到网址，这里就空着 */}
        {href && (
          <a className="ds-rows-sub" href={href} target="_blank" rel="noopener noreferrer">
            {s.url.replace(/^https?:\/\//, '').replace(/\/$/, '')}
          </a>
        )}
      </span>
      <span data-label="状态">
        <Badge tone={state.tone} dot>
          {state.text}
        </Badge>
        {s.error && (
          <span className="ds-rows-sub" style={{ marginTop: 3 }}>
            {s.error}
            {s.state === 'down' && ` · ${ago(s.downSince)}开始`}
          </span>
        )}
      </span>
      <span data-label="响应" className={mono}>
        {s.state === 'up' ? msText(s.ms) : '—'}
      </span>
      <span data-label="24 小时可用" className={mono}>
        {uptimeText(s.uptime24h)}
      </span>
      <span data-label="30 天可用" className={mono}>
        {uptimeText(s.uptime30d)}
      </span>
      <span data-label="证书剩余" className="ds-text-body-sm tnum">
        {cert ? (
          <Tooltip content={`${new Date(s.certExpiresAt).toLocaleString('zh-CN', { hour12: false })} 到期`}>
            <span style={{ color: cert.color }}>{cert.text}</span>
          </Tooltip>
        ) : (
          '—'
        )}
      </span>
    </div>
  );
}

const uptimeText = (v: number | null) => (v == null ? '—' : `${v}%`);
