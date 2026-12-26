import { useId, useMemo, useState } from 'react';
import {
  areaPath,
  gapThreshold,
  nearestTime,
  niceMax,
  niceMaxBytes,
  smoothPath,
  splitByGap,
  ticksOf,
  timeTicks,
  useMeasure,
} from './chart-utils';

export interface Series {
  key: string;
  label: string;
  color: string;
  /** null = 这一刻没有数据。线在这里断开，不当成 0 画 */
  values: Array<number | null>;
  /** tooltip 里怎么显示这个序列的值。i 是采样点下标，换算过的序列可以用它取回原值 */
  format: (v: number, i: number) => string;
  /** 每个点代表一段时间的均值时，把那段时间里的峰值也写出来 */
  peakText?: (i: number) => string;
}

interface Props {
  series: Series[];
  timestamps: number[];
  height?: number;
  /** 固定纵轴上界（比如 CPU 恒为 100）；不给就按数据自适应 */
  yMax?: number;
  yFormat?: (v: number) => string;
  /** 只有一条线时填充面积，多条线填充会互相盖住 */
  fill?: boolean;
  emptyHint?: string;
  /** 纵轴是字节量时按 1024 进制取整，刻度才对得上 bytes() 的显示 */
  byteScale?: boolean;
  /**
   * 横轴的固定起止（毫秒）。不给就从第一个点画到最后一个点。
   *
   * 长区间必须给：刚装上三天的机器选"30 天"，数据应该挤在右边十分之一，
   * 而不是把三天拉满整张图、看起来像有一个月的历史。
   */
  domain?: [number, number];
  /** 每个点代表多长一段时间。给了的话提示框写成区间 */
  stepMs?: number;
  /**
   * 点与点之间直接连直线。
   *
   * 平时贴着 0、偶尔冒一个尖的数据（丢包率）要用它：样条在尖峰两侧会往下过冲，
   * 看起来像丢包率成了负数。
   */
  straight?: boolean;
}

const PAD = { top: 14, right: 10, bottom: 24, left: 48 };

/**
 * 时间轴折线图。
 *
 * hover 时用一根垂直游标吸附到最近的采样点，而不是各条线各自找最近点 ——
 * 后者会出现"三条线的读数不在同一时刻"的错觉。
 *
 * 横轴按真实时刻定位，不按第几个点均分。均分的话，机器失联的那半天在图上根本不存在：
 * 断线前后两个点紧挨着，曲线连续得像什么都没发生过。
 */
export function TimeChart({
  series,
  timestamps,
  height = 220,
  yMax,
  yFormat = (v) => v.toFixed(0),
  fill = false,
  emptyHint = '暂无数据',
  byteScale = false,
  domain,
  stepMs,
  straight = false,
}: Props) {
  const [ref, width] = useMeasure<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const gid = useId().replace(/:/g, '');

  const n = timestamps.length;
  const drawable = n >= 2 && series.some((s) => s.values.some((v) => v != null));
  const innerW = Math.max(0, width - PAD.left - PAD.right);
  const innerH = height - PAD.top - PAD.bottom;

  const top = useMemo(() => {
    if (yMax != null) return yMax;
    const m = Math.max(...series.flatMap((s) => s.values.map((v) => v ?? 0)), 0);
    return byteScale ? niceMaxBytes(m || 1) : niceMax(m || 1);
  }, [series, yMax, byteScale]);

  const t0 = domain?.[0] ?? timestamps[0] ?? 0;
  const t1 = domain?.[1] ?? timestamps[n - 1] ?? 0;
  const xAt = (ts: number) => PAD.left + (t1 > t0 ? ((ts - t0) / (t1 - t0)) * innerW : innerW / 2);
  const xOf = (i: number) => xAt(timestamps[i]!);
  const yOf = (v: number) => PAD.top + innerH - (Math.max(0, v) / top) * innerH;

  const gap = useMemo(() => gapThreshold(timestamps), [timestamps]);

  const paths = useMemo(() => {
    if (width === 0 || n < 2) return [];
    // 失联的那段断开，不连一条直线过去 —— 那等于替机器编了一段数据
    const segments = splitByGap(timestamps, gap);
    return series.map((s) => {
      const runs: Array<Array<[number, number]>> = [];
      for (const [from, to] of segments) {
        let run: Array<[number, number]> = [];
        for (let i = from; i <= to; i++) {
          const v = s.values[i];
          if (v != null) run.push([xOf(i), yOf(v)]);
          else if (run.length > 0) {
            runs.push(run);
            run = [];
          }
        }
        if (run.length > 0) runs.push(run);
      }
      const tension = straight ? 0 : undefined;
      const parts = runs.map((pts) => {
        // 前后都断开的孤点画不成线，给它一个圆头小点，不然这个采样就看不见了
        if (pts.length === 1) {
          const [x, y] = pts[0]!;
          return { line: `M ${x} ${y} h 0.01`, area: '' };
        }
        return { line: smoothPath(pts, tension), area: areaPath(pts, PAD.top + innerH, tension) };
      });
      return {
        s,
        line: parts.map((p) => p.line).join(' '),
        area: parts.map((p) => p.area).join(' '),
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series, timestamps, width, top, innerW, innerH, t0, t1, gap, straight]);

  const yTicks = ticksOf(top, 4);

  // 标签按宽度限量，多了会挤在一起
  const xTicks = useMemo(
    () => (n < 2 || innerW <= 0 ? [] : timeTicks(t0, t1, Math.min(8, Math.max(2, Math.floor(innerW / 62))))),
    [n, t0, t1, innerW],
  );

  function onMove(e: React.MouseEvent<HTMLDivElement>) {
    if (!drawable || innerW <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left - PAD.left;
    const ratio = x / innerW;
    if (ratio < -0.02 || ratio > 1.02) {
      setHover(null);
      return;
    }
    const at = t0 + ratio * (t1 - t0);
    const i = nearestTime(timestamps, at);
    // 指在断开的那段中间时不吸附：那里没有数据，硬报最近一个点的读数是误导
    setHover(Math.abs(timestamps[i]! - at) > gap ? null : i);
  }

  const hoverX = hover != null ? xOf(hover) : 0;
  // tooltip 靠近右边缘时翻到左侧，避免被容器裁掉
  const flip = hoverX > width * 0.62;

  return (
    <div
      ref={ref}
      style={{ position: 'relative', width: '100%', height }}
      onMouseMove={onMove}
      onMouseLeave={() => setHover(null)}
    >
      {!drawable ? (
        <div
          className="ds-text-body-sm text-ds-description"
          style={{
            position: 'absolute',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
          }}
        >
          {emptyHint}
        </div>
      ) : (
        <svg width={width} height={height} style={{ display: 'block' }}>
          <defs>
            {series.map((s) => (
              <linearGradient key={s.key} id={`tc-${gid}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={s.color} stopOpacity="0.08" />
                <stop offset="100%" stopColor={s.color} stopOpacity="0" />
              </linearGradient>
            ))}
          </defs>

          {/* 网格与纵轴刻度 */}
          {yTicks.map((t, i) => {
            const y = yOf(t);
            return (
              <g key={i}>
                <line
                  x1={PAD.left}
                  y1={y}
                  x2={width - PAD.right}
                  y2={y}
                  stroke="var(--ds-grid-line)"
                  strokeWidth="1"
                  strokeDasharray={i === 0 ? undefined : '3 4'}
                />
                <text
                  x={PAD.left - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  className="tnum"
                  style={{ fontSize: 10.5, fontFamily: 'var(--font-mono)', fill: 'var(--ds-text-description)' }}
                >
                  {yFormat(t)}
                </text>
              </g>
            );
          })}

          {/* 横轴时间 */}
          {xTicks.map((t) => {
            const x = xAt(t.ts);
            // 贴着两端的标签向内对齐，不然会被裁掉半个字
            const anchor = x < PAD.left + 14 ? 'start' : x > width - PAD.right - 14 ? 'end' : 'middle';
            return (
              <text
                key={t.ts}
                x={x}
                y={height - 7}
                textAnchor={anchor}
                className="tnum"
                style={{ fontSize: 10.5, fontFamily: 'var(--font-mono)', fill: 'var(--ds-text-description)' }}
              >
                {t.label}
              </text>
            );
          })}

          {fill &&
            paths.map(({ s, area }) => (
              <path key={`a-${s.key}`} d={area} fill={`url(#tc-${gid}-${s.key})`} />
            ))}

          {paths.map(({ s, line }) => (
            <path
              key={s.key}
              d={line}
              fill="none"
              stroke={s.color}
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ))}

          {/* 游标 */}
          {hover != null && (
            <g>
              <line
                x1={hoverX}
                y1={PAD.top}
                x2={hoverX}
                y2={PAD.top + innerH}
                stroke="var(--ds-border-strong)"
                strokeWidth="1"
              />
              {series.map((s) => {
                const v = s.values[hover];
                return v == null ? null : (
                  <circle
                    key={s.key}
                    cx={hoverX}
                    cy={yOf(v)}
                    r="3.4"
                    fill="var(--ds-bg-surface)"
                    stroke={s.color}
                    strokeWidth="2"
                  />
                );
              })}
            </g>
          )}
        </svg>
      )}

      {hover != null && drawable && (
        <div
          className="ds-dropdown"
          style={{
            position: 'absolute',
            left: flip ? undefined : Math.min(hoverX + 12, width - 8),
            right: flip ? Math.max(width - hoverX + 12, 8) : undefined,
            top: PAD.top,
            padding: '8px 10px',
            pointerEvents: 'none',
            minWidth: 132,
            zIndex: 5,
          }}
        >
          <div
            className="ds-text-caption tnum text-ds-description"
            style={{ marginBottom: 5 }}
          >
            {pointTime(timestamps[hover]!, stepMs)}
          </div>
          {series.map((s) => (
            <div
              key={s.key}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                justifyContent: 'space-between',
                marginTop: 2,
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 2,
                    background: s.color,
                    flexShrink: 0,
                  }}
                />
                <span className="ds-text-caption text-ds-secondary">{s.label}</span>
              </span>
              <span
                className="ds-text-caption tnum"
                style={{ fontWeight: 600, color: 'var(--ds-text-primary)' }}
              >
                {s.values[hover] == null ? '—' : s.format(s.values[hover], hover)}
                {s.peakText && s.values[hover] != null && (
                  <span className="text-ds-description" style={{ fontWeight: 400 }}>
                    {' '}
                    峰值 {s.peakText(hover)}
                  </span>
                )}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 提示框里的时刻。一个点代表一段时间时写成区间，免得被读成那一瞬间的值 */
function pointTime(ts: number, stepMs?: number): string {
  const hm = (t: number) =>
    new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const day = new Date(ts).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
  return stepMs ? `${day} ${hm(ts)} – ${hm(ts + stepMs)}` : `${day} ${hm(ts)}`;
}
