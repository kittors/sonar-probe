import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type NodeProbe, type NodeProbesView, type ProbeRange } from '../lib/api';
import { useAuth } from '../lib/auth';
import { ago } from '../lib/format';
import { useAsync } from '../lib/live';
import { AGENT_STATE_NOTE, intervalText, lossText, lossTone, msText, PROBE_KIND_LABEL } from '../lib/probes';
import { ChartCard } from './charts/ChartCard';
import { LINE_COLORS, niceMax } from './charts/chart-utils';
import { TimeChart } from './charts/TimeChart';
import { IconNetwork } from './icons';
import { Alert, EmptyState, Segmented, Skeleton } from './ui';

/**
 * 机器详情的「线路」：从这台机器出发，到各个目标的延迟和丢包。
 *
 * 目标列表同时是图例和开关。目标可能有几十个，图上画不下那么多条线，
 * 所以由人挑着看，列表里的数字则始终是全的。
 */

const RANGE_LABEL: Record<ProbeRange, string> = {
  '1h': '1 小时',
  '6h': '6 小时',
  '24h': '24 小时',
  '7d': '7 天',
  '30d': '30 天',
};

const COLS = 'minmax(200px, 2.2fr) minmax(120px, 1fr) minmax(90px, 0.8fr) minmax(90px, 0.8fr)';

export function NodeProbes({ nodeId }: { nodeId: string }) {
  const { can } = useAuth();
  const [range, setRange] = useState<ProbeRange>('1h');
  // 区间跟着数据一起存：切换时旧图还会留几百毫秒，标题要和它对得上
  const view = useAsync(() => api.nodeProbes(nodeId, range).then((v) => ({ ...v, range })), [nodeId, range]);

  const { reload } = view;
  useEffect(() => {
    const t = setInterval(reload, range === '1h' ? 20_000 : range === '7d' || range === '30d' ? 300_000 : 60_000);
    return () => clearInterval(t);
  }, [range, reload]);

  if (!view.data) {
    return view.loading ? (
      <div style={{ display: 'grid', gap: 12 }}>
        <Skeleton height={48} />
        <Skeleton height={48} />
        <Skeleton height={240} radius={8} />
      </div>
    ) : (
      <Alert title="读取线路数据失败">{view.error}</Alert>
    );
  }

  const { state, probes } = view.data;
  if (probes.length === 0) {
    return (
      <EmptyState
        icon={<IconNetwork size={22} />}
        title="还没有从这台机器测的线路"
        hint={
          can('probe:manage')
            ? '加几个目标，比如三网的测速点或者你自己的入口，这里就会画出延迟和丢包。'
            : '管理员在「管理后台 › 探测」里添加目标之后，这里会画出延迟和丢包。'
        }
        action={
          can('probe:manage') && (
            <Link to="/admin/probes" className="ds-btn ds-btn-ghost">
              去添加目标
            </Link>
          )
        }
      />
    );
  }

  return (
    <>
      {state !== 'ready' && (
        <div style={{ marginBottom: 16 }}>
          <Alert tone="warn" title={AGENT_STATE_NOTE[state].title}>
            {AGENT_STATE_NOTE[state].hint}
          </Alert>
        </div>
      )}
      {view.error && (
        <div style={{ marginBottom: 16 }}>
          <Alert tone="warn" title="刷新失败，下面是上一次的数据">
            {view.error}
          </Alert>
        </div>
      )}
      <Lines
        view={view.data}
        rangeLabel={RANGE_LABEL[view.data.range]}
        dim={view.loading && view.data.range !== range}
        control={
          <Segmented
            value={range}
            onChange={setRange}
            ariaLabel="时间范围"
            options={(Object.keys(RANGE_LABEL) as ProbeRange[]).map((r) => ({ value: r, label: RANGE_LABEL[r] }))}
          />
        }
      />
    </>
  );
}

/**
 * 每个颜色现在归哪个目标。
 *
 * 颜色跟着目标走：关掉一条线，剩下的不会换颜色；重新打开，拿回的还是原来那个颜色。
 * 只有颜色不够用、别的目标要上图时，才把已经关掉的那条的颜色让出来。
 */
function useLineSlots(ids: string[]) {
  const [slots, setSlots] = useState<string[]>([]);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());

  // 目标被删了就腾出位置，新加的目标补进空位
  const owned = useMemo(() => {
    const kept = LINE_COLORS.map((_, i) => (slots[i] && ids.includes(slots[i]) ? slots[i] : undefined));
    const waiting = ids.filter((id) => !kept.includes(id));
    return kept.map((id) => id ?? waiting.shift());
  }, [slots, ids]);

  const colorOf = (id: string): string | null => {
    const i = owned.indexOf(id);
    return i >= 0 && !hidden.has(id) ? LINE_COLORS[i]! : null;
  };
  // 还能不能再画一条
  const canShow = (id: string) => owned.includes(id) || owned.some((o) => !o || hidden.has(o));

  const toggle = (id: string) => {
    if (colorOf(id)) {
      setSlots(owned.map((o) => o ?? ''));
      setHidden(new Set([...hidden, id]));
      return;
    }
    if (!canShow(id)) return;
    const next = [...owned];
    if (!owned.includes(id)) next[owned.findIndex((o) => !o || hidden.has(o))] = id;
    setSlots(next.map((o) => o ?? ''));
    setHidden(new Set([...hidden].filter((h) => h !== id)));
  };

  return { colorOf, canShow, toggle };
}

function Lines({
  view,
  rangeLabel,
  dim,
  control,
}: {
  view: NodeProbesView;
  rangeLabel: string;
  dim: boolean;
  control: React.ReactNode;
}) {
  const { probes, since, until, stepMs } = view;
  const ids = useMemo(() => probes.map((p) => p.id), [probes]);
  const { colorOf, canShow, toggle } = useLineSlots(ids);

  // 铺满整个区间的时间格，没数据的格子填空 —— 刚加的目标只有最右边一小截，断线那段就是断的
  const { ts, byProbe } = useMemo(() => {
    const grid: number[] = [];
    for (let t = since; t <= until; t += stepMs) grid.push(t);
    return { ts: grid, byProbe: new Map(probes.map((p) => [p.id, new Map(p.points.map((x) => [x.ts, x]))])) };
  }, [probes, since, until, stepMs]);

  const shown = probes.flatMap((p) => {
    const color = colorOf(p.id);
    return color ? [{ probe: p, color, points: ts.map((t) => byProbe.get(p.id)!.get(t)) }] : [];
  });
  const worstLoss = Math.max(0, ...shown.flatMap((s) => s.points.map((x) => x?.loss ?? 0)));

  const chart = { timestamps: ts, domain: [since, until] as [number, number], stepMs, height: 240 };
  const emptyHint = shown.length === 0 ? '在上面选一条线路' : '这段时间没有数据';

  return (
    <div style={{ opacity: dim ? 0.55 : 1, transition: 'opacity 0.18s ease' }}>
      <div className="ds-section-bar">
        <span className="ds-text-body-sm text-ds-description tnum">
          每个点是 {intervalText(stepMs / 1000)}的均值，悬停可看峰值
          {probes.length > LINE_COLORS.length && ` · 图上最多同时画 ${LINE_COLORS.length} 条，要换先关掉一条`}
        </span>
        {control}
      </div>

      <div style={{ '--cols': COLS, marginBottom: 22 } as React.CSSProperties}>
        <div className="ds-rows-head" aria-hidden="true">
          <span>目标</span>
          <span>最近一轮</span>
          <span>{rangeLabel}平均</span>
          <span>{rangeLabel}丢包</span>
        </div>
        {probes.map((p) => (
          <LineRow
            key={p.id}
            probe={p}
            color={colorOf(p.id)}
            locked={!canShow(p.id)}
            onToggle={() => toggle(p.id)}
            rangeLabel={rangeLabel}
          />
        ))}
      </div>

      <div className="ds-chart-grid">
        <ChartCard title="延迟（ms）">
          <TimeChart
            {...chart}
            emptyHint={emptyHint}
            yFormat={(v) => String(Number(v.toFixed(2)))}
            series={shown.map(({ probe, color, points }) => ({
              key: probe.id,
              label: probe.name,
              color,
              values: points.map((x) => x?.ms ?? null),
              format: (v) => msText(v),
              peakText: (i) => msText(points[i]?.msMax),
            }))}
          />
        </ChartCard>
        <ChartCard title="丢包率">
          <TimeChart
            {...chart}
            straight
            emptyHint={emptyHint}
            // 至少留到 20%：全程没丢包时把 0 到 1% 撑满整张图，偶尔丢一个包看着像断了线
            yMax={Math.min(100, niceMax(Math.max(20, worstLoss)))}
            yFormat={(v) => `${Number(v.toFixed(1))}%`}
            series={shown.map(({ probe, color, points }) => ({
              key: probe.id,
              label: probe.name,
              color,
              values: points.map((x) => x?.loss ?? null),
              format: (v) => lossText(v),
              peakText: (i) => lossText(points[i]?.lossMax),
            }))}
          />
        </ChartCard>
      </div>
    </div>
  );
}

function LineRow({
  probe: p,
  color,
  locked,
  onToggle,
  rangeLabel,
}: {
  probe: NodeProbe;
  color: string | null;
  locked: boolean;
  onToggle: () => void;
  rangeLabel: string;
}) {
  const about = [PROBE_KIND_LABEL[p.kind], p.address, `每 ${intervalText(p.intervalSeconds)}`].filter(Boolean);
  return (
    <div className="ds-rows-row">
      <button
        type="button"
        className="ds-line-toggle"
        aria-pressed={color !== null}
        aria-disabled={locked || undefined}
        onClick={onToggle}
        style={{ '--line': color ?? undefined } as React.CSSProperties}
      >
        <span className="ds-line-swatch" aria-hidden="true" />
        <span style={{ minWidth: 0 }}>
          <span className="ds-text-body-sm" style={{ fontWeight: 500, color: 'var(--ds-text-primary)' }}>
            {p.name}
          </span>
          <span className="ds-rows-sub">{about.join(' · ')}</span>
        </span>
      </button>
      <span data-label="最近一轮">
        <LastRound last={p.last} />
      </span>
      <span data-label={`${rangeLabel}平均`} className="ds-mono ds-text-body-sm">
        {msText(p.ms)}
      </span>
      <span data-label={`${rangeLabel}丢包`} className="ds-mono ds-text-body-sm" style={{ color: lossTone(p.loss) }}>
        {lossText(p.loss)}
      </span>
    </div>
  );
}

function LastRound({ last }: { last: NodeProbe['last'] }) {
  if (!last) return <span className="ds-text-body-sm text-ds-description">还没有结果</span>;
  return (
    <>
      {last.ms == null ? (
        <span className="ds-text-body-sm" style={{ color: 'var(--color-danger)' }}>
          {last.error || '没有回应'}
        </span>
      ) : (
        <span className="ds-mono ds-text-body-sm" style={{ color: 'var(--ds-text-primary)' }}>
          {msText(last.ms)}
          {last.loss != null && last.loss > 0 && (
            <span style={{ color: lossTone(last.loss) }}> 丢 {lossText(last.loss)}</span>
          )}
        </span>
      )}
      <span className="ds-rows-sub">{ago(last.ts)}</span>
    </>
  );
}
