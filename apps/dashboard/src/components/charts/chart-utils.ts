import { useEffect, useRef, useState } from 'react';

/** 测容器宽度。图表要按真实像素画才能让 hover 命中和刻度对齐。 */
export function useMeasure<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      setWidth((prev) => (Math.abs(prev - w) > 0.5 ? w : prev));
    });
    ro.observe(el);
    setWidth(el.getBoundingClientRect().width);
    return () => ro.disconnect();
  }, []);

  return [ref, width];
}

/**
 * Catmull-Rom 转三次贝塞尔的平滑折线。
 *
 * 直接用折线画监控曲线会显得毛躁，用样条平滑后才有那种"顺"的观感。
 * tension 别调太大，否则曲线会在数据点之间过冲，看起来像出现了实际不存在的峰值。
 */
export function smoothPath(pts: Array<[number, number]>, tension = 0.22): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0]![0]} ${pts[0]![1]}`;
  if (pts.length === 2) return `M ${pts[0]![0]} ${pts[0]![1]} L ${pts[1]![0]} ${pts[1]![1]}`;

  let d = `M ${pts[0]![0]} ${pts[0]![1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i === 0 ? 0 : i - 1]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[i + 2 < pts.length ? i + 2 : pts.length - 1]!;

    const c1x = p1[0] + ((p2[0] - p0[0]) / 6) * tension * 3;
    const c1y = p1[1] + ((p2[1] - p0[1]) / 6) * tension * 3;
    const c2x = p2[0] - ((p3[0] - p1[0]) / 6) * tension * 3;
    const c2y = p2[1] - ((p3[1] - p1[1]) / 6) * tension * 3;

    d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p2[0].toFixed(2)} ${p2[1].toFixed(2)}`;
  }
  return d;
}

/** 把平滑曲线闭合成面积。 */
export function areaPath(pts: Array<[number, number]>, baseY: number, tension = 0.22): string {
  if (pts.length === 0) return '';
  const line = smoothPath(pts, tension);
  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  return `${line} L ${last[0]} ${baseY} L ${first[0]} ${baseY} Z`;
}

/**
 * 取"好看"的刻度上界。
 *
 * 直接用 max 会让曲线顶到边框，且刻度是 87.3 这种读不出来的数。
 * 这里向上取整到 1/2/2.5/5 的整数倍。
 */
export function niceMax(max: number, ticks = 4): number {
  if (max <= 0) return 1;
  const rough = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / mag;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return step * mag * ticks;
}

/**
 * 字节专用的刻度上界。
 *
 * niceMax 按十进制取整，配上 1024 进制的 bytes() 会得出"977 KB""23 GB"这种刻度 ——
 * 数字本身是整的，换算成 KB/GB 之后就不整了。这里先归一到当前量级单位内再取整，
 * 刻度才会落在 25 GB、100 KB 这类读得出来的位置上。
 */
export function niceMaxBytes(max: number, ticks = 4): number {
  if (max <= 0) return 1024;
  let unit = 1;
  while (max / unit >= 1024 && unit < 1024 ** 5) unit *= 1024;
  const inUnit = max / unit;
  const rough = inUnit / ticks;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / mag;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return step * mag * ticks * unit;
}

export function ticksOf(max: number, count = 4): number[] {
  return Array.from({ length: count + 1 }, (_, i) => (max / count) * i);
}

/** 在数组里找最接近目标 x 的下标，用于 hover 吸附。 */
export function nearestIndex(len: number, ratio: number): number {
  if (len <= 0) return -1;
  return Math.max(0, Math.min(len - 1, Math.round(ratio * (len - 1))));
}

/**
 * 图表配色。
 *
 * 全部走 CSS 变量而不是写死色值 —— 变量在 theme.css 里按主题各给一套，
 * SVG 的 stroke/fill 认 var()，所以图表能跟着主题一起变。
 *
 * 两条线的图是"炭黑 + 橙"：主序列炭黑，对照序列橙，一深一亮，不再引入第三种色相。
 */
export const SERIES = {
  cpu: 'var(--chart-cpu)',
  mem: 'var(--chart-mem)',
  disk: 'var(--chart-disk)',
  load: 'var(--chart-load)',
  rx: 'var(--chart-rx)',
  tx: 'var(--chart-tx)',
  read: 'var(--chart-disk)',
  write: 'var(--chart-load)',
  danger: 'var(--color-danger)',
} as const;

/**
 * 服务分类 → 颜色。榜单和图例共用。
 *
 * 分类要彼此分得开，所以这里是一组单独的分类色（--chart-c1…c7），
 * 低饱和、偏暖，和炭黑 + 橙的主色调放在一起不打架。
 * "已关闭"和"其他"用最浅的那档：它们是兜底，不该和真实服务抢眼。
 */
export const CATEGORY_COLOR: Record<string, string> = {
  web: 'var(--chart-c1)',
  database: 'var(--chart-c2)',
  container: 'var(--chart-c6)',
  transfer: 'var(--chart-c4)',
  system: 'var(--chart-c3)',
  app: 'var(--chart-c5)',
  other: 'var(--chart-c7)',
  closed: 'var(--chart-c7)',
};

/**
 * 同一张图上画好几条折线时用的颜色，按顺序取，用完为止，不循环。
 *
 * 分类色（--chart-c*）给色块用没问题，画成 1.5px 的细线就分不开了，
 * 色弱的人更是只看得出两三条，所以单独配了一组。六条是上限，再多颜色就开始互相像。
 */
export const LINE_COLORS = [1, 2, 3, 4, 5, 6].map((i) => `var(--chart-line-${i})`);

export const CATEGORY_LABEL: Record<string, string> = {
  web: '网站/反代',
  database: '数据库',
  container: '容器',
  transfer: '传输/备份',
  system: '系统',
  app: '应用',
  other: '其他',
  closed: '已关闭',
};

/**
 * 威胁分 → 颜色档位。
 *
 * 正常的来源不上色。之前低分是绿色，一张表里几十行都挂着绿条绿标，
 * 真正可疑的那两行反而被冲淡了 —— 颜色只该花在需要人看的地方。
 */
export function threatColor(score: number): string {
  if (score >= 75) return 'var(--color-danger)';
  if (score >= 50) return 'var(--color-warn)';
  if (score >= 25) return 'var(--chart-caution)';
  return 'var(--ds-data)';
}

export function threatLabel(score: number): string {
  if (score >= 75) return '高危';
  if (score >= 50) return '可疑';
  if (score >= 25) return '关注';
  return '正常';
}

// ————————————————————————————————————————————————————————
// 时间轴
// ————————————————————————————————————————————————————————

/**
 * 两个点隔多久算断开。
 *
 * 以这批点的典型间隔（中位数）为准，因为同一张图要画三秒一个点的 15 分钟，
 * 也要画一小时一个点的 30 天，写死任何一个值都只对得上其中一种。
 * 下限 30 秒：偶尔丢两三次上报很平常，不该把曲线切得支离破碎。
 */
export function gapThreshold(ts: number[]): number {
  if (ts.length < 3) return Infinity;
  const diffs = ts.slice(1).map((t, i) => t - ts[i]!);
  diffs.sort((a, b) => a - b);
  return Math.max(30_000, diffs[Math.floor(diffs.length / 2)]! * 3.2);
}

/** 按间隔切成连续的几段，返回每段的首尾下标（含）。 */
export function splitByGap(ts: number[], threshold: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let from = 0;
  for (let i = 1; i <= ts.length; i++) {
    if (i === ts.length || ts[i]! - ts[i - 1]! > threshold) {
      out.push([from, i - 1]);
      from = i;
    }
  }
  return out;
}

/** 离给定时刻最近的点。ts 必须升序且非空。 */
export function nearestTime(ts: number[], at: number): number {
  let lo = 0;
  let hi = ts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ts[mid]! < at) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 && at - ts[lo - 1]! < ts[lo]! - at ? lo - 1 : lo;
}

const DAY = 86_400_000;

/**
 * 横轴刻度。
 *
 * 两天以内写时分，均匀分布；更长的区间写日期并对齐到当天零点 ——
 * 七天的图上标"14:37"没有人知道是哪一天的 14:37。
 */
export function timeTicks(t0: number, t1: number, max: number): Array<{ ts: number; label: string }> {
  if (!(t1 > t0)) return [];
  if (t1 - t0 <= 2 * DAY) {
    const n = Math.min(6, max);
    return Array.from({ length: n }, (_, i) => {
      const ts = t0 + ((t1 - t0) * i) / (n - 1);
      return {
        ts,
        label: new Date(ts).toLocaleTimeString('zh-CN', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }),
      };
    });
  }
  const every = Math.max(1, Math.ceil((t1 - t0) / DAY / max));
  const out: Array<{ ts: number; label: string }> = [];
  const d = new Date(t0);
  d.setHours(0, 0, 0, 0);
  if (d.getTime() < t0) d.setDate(d.getDate() + 1);
  // 用 setDate 逐日推进而不是加 24 小时：夏令时那天不是 24 小时，会偏出一小时
  for (; d.getTime() <= t1; d.setDate(d.getDate() + every)) {
    out.push({ ts: d.getTime(), label: `${d.getMonth() + 1}/${d.getDate()}` });
  }
  return out;
}
