/**
 * 流量用量预测：按近几天的速度，这个周期的配额哪天用完。
 *
 * "用了 60%"在周期第三天和第二十七天是完全不同的两件事，而人盯着进度条看不出来 ——
 * 等它变红的时候往往已经没有余量可以调整了。
 *
 * 速度取**近三个完整天加今天已经过去的部分**，不取"本周期至今的平均"：
 * 周期刚开始时后者只有几个小时的样本，一次备份就能让它预言三天后断流；
 * 而月中才开始的异常大流量，又会被前半个月的平静稀释到看不出来。
 * 窗口可以跨进上个周期，速度是机器的属性，和账单日无关。
 *
 * 纯函数，不碰数据库，和 billing.ts 一样是为了能直接拿数字去测。
 */

const DAY = 86_400_000;

/** 用几个完整天来算速度。 */
export const FORECAST_DAYS = 3;
/** 少于这么久的数据不预测。一天之内的忙闲起伏就足以让结论差出好几倍 */
const MIN_WINDOW = DAY;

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

export function forecastTraffic(input: {
  now: number;
  /** 本周期已用（含人工校准），按计费方向合并过 */
  used: number;
  quota: number;
  /** 本周期结束的时刻 */
  cycleEnd: number;
  /** 速度窗口的起点。刚装上不久的机器是装上的那一刻，不是三天前 */
  windowStart: number;
  /** 窗口内一共用了多少，同样按计费方向合并过 */
  windowBytes: number;
  dayKey: (ts: number) => string;
}): TrafficForecast | null {
  const { now, used, quota, cycleEnd, windowStart, windowBytes, dayKey } = input;
  // 不限量的机器没有"用完"这回事
  if (!(quota > 0)) return null;

  const span = now - windowStart;
  const enough = span >= MIN_WINDOW;
  const perDay = enough ? (Math.max(0, windowBytes) / span) * DAY : 0;
  const projected = used + (perDay * Math.max(0, cycleEnd - now)) / DAY;

  const base = { perDay: Math.round(perDay), projected: Math.round(projected), exhaustDay: '', exhaustAt: 0 };
  // 超没超是既成事实，数据再少也要说
  if (used >= quota) return { ...base, state: 'exceeded' };
  if (!enough) return { ...base, state: 'insufficient' };
  if (perDay <= 0) return { ...base, state: 'ok' };

  const exhaustAt = Math.round(now + ((quota - used) / perDay) * DAY);
  if (exhaustAt >= cycleEnd) return { ...base, state: 'ok' };
  return { ...base, state: 'over', exhaustAt, exhaustDay: dayKey(exhaustAt) };
}
