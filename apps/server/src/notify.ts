/**
 * 告警推送：渠道、发件箱、发送。
 *
 * 三条规矩贯穿整个文件：
 *
 *   先落库再发 —— 告警先进发件箱，发成功才删。断网的那几分钟恰恰最可能出告警，
 *     发一次失败就算了，等于最需要它的时候它不在。
 *
 *   凭据只进不出 —— bot token、webhook 地址、Authorization 存进来就不再原样返回，
 *     界面上只看得到尾巴几位；报错里也一律抹掉，因为 Telegram 的 token 就在 URL 里，
 *     随手把请求地址拼进错误信息就等于泄漏。
 *
 *   换了目的地就要重填凭据 —— 否则一个有设置权限的人可以把 API 地址改成自己的机器、
 *     token 那一栏留空，点一下"发测试"就把它收走了。
 */

import { randomUUID } from 'node:crypto';
import { db } from './db.js';
import { getSettings, stampIn } from './settings.js';

// ————————————————————————————————————————————————————————
// 要推送的内容
// ————————————————————————————————————————————————————————

export interface AlertNote {
  /** offline / disk / quota / forecast / expiry / rule / test */
  kind: string;
  level: 'info' | 'warn' | 'error';
  /** ongoing = 渠道刚配好时补发的、此前就已经存在的告警 */
  status: 'firing' | 'resolved' | 'ongoing';
  nodeId: string;
  nodeName: string;
  message: string;
  ts: number;
}

/** 各家对单条文本的上限里最小的是企业微信的 2048 **字节**，一个汉字占 3 个。超出的只报数量 */
const MAX_TEXT_BYTES = 1900;

const ICON = { info: '🔵', warn: '🟡', error: '🔴' } as const;

/** 几条告警合成一条推送。一次机房断网可能同时掉五台，不该响五声 */
export function composeMessage(notes: AlertNote[]): { title: string; text: string } {
  const { panelName, timezone } = getSettings();
  const resolved = notes.filter((n) => n.status === 'resolved').length;
  const firing = notes.length - resolved;

  const parts: string[] = [];
  if (firing > 0) parts.push(`${firing} 条告警`);
  if (resolved > 0) parts.push(`${resolved} 条恢复`);
  const title =
    notes.length === 1 && notes[0]!.kind === 'test' ? `【${panelName}】测试消息` : `【${panelName}】${parts.join('，')}`;

  const lines: string[] = [];
  let used = Buffer.byteLength(title);
  for (const [i, n] of notes.entries()) {
    const icon = n.status === 'resolved' ? '🟢' : ICON[n.level];
    const line = `${icon} ${n.status === 'ongoing' ? '仍未解除：' : ''}${n.message} · ${stampIn(timezone, n.ts)}`;
    const size = Buffer.byteLength(line) + 1;
    if (used + size > MAX_TEXT_BYTES && i > 0) {
      lines.push(`……还有 ${notes.length - i} 条，请打开面板查看`);
      break;
    }
    lines.push(line);
    used += size;
  }
  return { title, text: [title, ...lines].join('\n') };
}

// ————————————————————————————————————————————————————————
// 渠道
// ————————————————————————————————————————————————————————

export type ChannelKind = 'telegram' | 'webhook';

interface TelegramConfig {
  token: string;
  chatId: string;
  /** 群组里的话题编号，空 = 不指定 */
  threadId: string;
  /** 自建的 Bot API 或反向代理，空 = 官方地址 */
  apiBase: string;
}

interface WebhookConfig {
  url: string;
  authorization: string;
  /** 自定义请求体，JSON，字符串里可以用 {{title}} {{text}}。空 = 默认格式 */
  template: string;
}

interface ChannelRow {
  id: string;
  kind: ChannelKind;
  name: string;
  enabled: number;
  config: string;
  created_at: number;
  updated_at: number;
  last_ok_at: number;
  last_error: string;
  last_error_at: number;
  fail_count: number;
  next_at: number;
}

/** 发给前端的样子。**这里不允许出现任何一个完整的凭据** */
export interface ChannelView {
  id: string;
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  lastOkAt: number;
  lastError: string;
  lastErrorAt: number;
  /** 发件箱里还压着几批没送出去 */
  pending: number;
  telegram?: { tokenHint: string; chatId: string; threadId: string; apiBase: string };
  webhook?: { urlHint: string; hasAuthorization: boolean; template: string };
}

export interface ChannelInput {
  kind?: string;
  name?: string;
  enabled?: boolean;
  /** 凭据类字段：不传或留空 = 保持原值 */
  token?: string;
  chatId?: string;
  threadId?: string;
  apiBase?: string;
  url?: string;
  /** 传 null 表示清除 */
  authorization?: string | null;
  template?: string;
}

export class ChannelError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'ChannelError';
  }
}

const MAX_CHANNELS = 20;

const tail = (s: string) => (s.length >= 12 ? `…${s.slice(-4)}` : '…');

function urlHint(url: string): string {
  try {
    const u = new URL(url);
    const rest = url.slice(u.origin.length);
    return rest.length > 1 ? `${u.origin}/${tail(rest)}` : u.origin;
  } catch {
    return '…';
  }
}

function rowOf(id: string): ChannelRow | null {
  return (db.prepare('SELECT * FROM notify_channels WHERE id=?').get(id) as unknown as ChannelRow) ?? null;
}

function toView(row: ChannelRow): ChannelView {
  const pending = db
    .prepare('SELECT COUNT(*) AS n FROM notify_outbox WHERE channel_id=?')
    .get(row.id) as { n: number };
  const view: ChannelView = {
    id: row.id,
    kind: row.kind,
    name: row.name,
    enabled: Number(row.enabled) === 1,
    lastOkAt: row.last_ok_at,
    lastError: row.last_error,
    lastErrorAt: row.last_error_at,
    pending: pending.n,
  };
  if (row.kind === 'telegram') {
    const c = JSON.parse(row.config) as TelegramConfig;
    view.telegram = {
      tokenHint: tail(c.token),
      chatId: c.chatId,
      threadId: c.threadId,
      apiBase: c.apiBase,
    };
  } else {
    const c = JSON.parse(row.config) as WebhookConfig;
    view.webhook = {
      urlHint: urlHint(c.url),
      hasAuthorization: c.authorization !== '',
      template: c.template,
    };
  }
  return view;
}

export function listChannels(): ChannelView[] {
  const rows = db.prepare('SELECT * FROM notify_channels ORDER BY created_at').all();
  return (rows as unknown as ChannelRow[]).map(toView);
}

export function getChannel(id: string): ChannelView | null {
  const row = rowOf(id);
  return row ? toView(row) : null;
}

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** 只放行 http/https，且不许把账号密码写进地址 —— fetch 会直接拒绝那种地址 */
function parseHttpUrl(raw: string, label: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ChannelError(`${label}不是一个完整的网址`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ChannelError(`${label}只支持 http 和 https`);
  }
  if (u.username || u.password) {
    throw new ChannelError(`${label}里不能带用户名和密码，请改用 Authorization`);
  }
  return u;
}

function telegramConfig(input: ChannelInput, prev: TelegramConfig | null): TelegramConfig {
  const token = text(input.token, 200) || prev?.token || '';
  if (!token) throw new ChannelError('请填写 Bot Token');
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
    throw new ChannelError('Bot Token 的格式不对，应该形如 123456789:AA…');
  }

  const chatId = input.chatId === undefined ? (prev?.chatId ?? '') : text(input.chatId, 64);
  if (!/^(-?\d+|@[A-Za-z0-9_]{4,})$/.test(chatId)) {
    throw new ChannelError('Chat ID 应该是一串数字（群组以 - 开头），或者 @频道名');
  }

  const threadId = input.threadId === undefined ? (prev?.threadId ?? '') : text(input.threadId, 20);
  if (threadId && !/^\d+$/.test(threadId)) throw new ChannelError('话题编号应该是一串数字');

  let apiBase = prev?.apiBase ?? '';
  if (input.apiBase !== undefined) {
    const raw = text(input.apiBase, 300);
    apiBase = raw ? parseHttpUrl(raw, 'API 地址').toString().replace(/\/+$/, '') : '';
  }
  if (prev && apiBase !== prev.apiBase && !text(input.token, 200)) {
    throw new ChannelError('换了 API 地址，需要重新填一次 Bot Token');
  }
  return { token, chatId, threadId, apiBase };
}

function webhookConfig(input: ChannelInput, prev: WebhookConfig | null): WebhookConfig {
  const nextUrl = text(input.url, 2000);
  const url = nextUrl ? parseHttpUrl(nextUrl, 'Webhook 地址').toString() : (prev?.url ?? '');
  if (!url) throw new ChannelError('请填写 Webhook 地址');

  let authorization = prev?.authorization ?? '';
  if (input.authorization === null) authorization = '';
  else if (text(input.authorization, 2000)) authorization = text(input.authorization, 2000);
  // 换行会被拿来塞进别的请求头，非 ASCII 字符 fetch 会直接抛错
  if (!/^[\x20-\x7e]*$/.test(authorization)) {
    throw new ChannelError('Authorization 只能包含英文、数字和常见符号');
  }
  if (prev && url !== prev.url && authorization && authorization === prev.authorization && !text(input.authorization, 2000)) {
    throw new ChannelError('换了 Webhook 地址，需要重新填一次 Authorization');
  }

  const template = input.template === undefined ? (prev?.template ?? '') : text(input.template, 4000);
  if (template) {
    try {
      JSON.parse(template);
    } catch {
      throw new ChannelError('自定义格式不是合法的 JSON');
    }
    if (!template.includes('{{text}}') && !template.includes('{{title}}')) {
      throw new ChannelError('自定义格式里要有 {{text}} 或 {{title}}，不然收到的消息里没有内容');
    }
  }
  return { url, authorization, template };
}

export function createChannel(input: ChannelInput): ChannelView {
  const kind = input.kind;
  if (kind !== 'telegram' && kind !== 'webhook') throw new ChannelError('不支持的渠道类型');
  const count = db.prepare('SELECT COUNT(*) AS n FROM notify_channels').get() as { n: number };
  if (count.n >= MAX_CHANNELS) throw new ChannelError(`最多只能配 ${MAX_CHANNELS} 个渠道`);

  const config = kind === 'telegram' ? telegramConfig(input, null) : webhookConfig(input, null);
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    `INSERT INTO notify_channels (id,kind,name,enabled,config,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(
    id,
    kind,
    text(input.name, 40) || (kind === 'telegram' ? 'Telegram' : 'Webhook'),
    input.enabled === false ? 0 : 1,
    JSON.stringify(config),
    now,
    now,
  );
  return getChannel(id)!;
}

export function updateChannel(id: string, input: ChannelInput): ChannelView {
  const row = rowOf(id);
  if (!row) throw new ChannelError('这个渠道已经不在了', 404);

  const prev = JSON.parse(row.config);
  const config = row.kind === 'telegram' ? telegramConfig(input, prev) : webhookConfig(input, prev);
  const enabled = input.enabled === undefined ? Number(row.enabled) === 1 : input.enabled;

  // 改过配置就清掉退避：人刚修好 token，不该还要等一个小时才重试
  db.prepare(
    `UPDATE notify_channels
     SET name=?, enabled=?, config=?, updated_at=?, fail_count=0, next_at=0
     WHERE id=?`,
  ).run(text(input.name, 40) || row.name, enabled ? 1 : 0, JSON.stringify(config), Date.now(), id);
  // 停用期间攒着的旧告警，重新启用时没有意义；那时会按当时的实况补发一份
  if (!enabled) db.prepare('DELETE FROM notify_outbox WHERE channel_id=?').run(id);
  return getChannel(id)!;
}

export function deleteChannel(id: string): boolean {
  db.prepare('DELETE FROM notify_outbox WHERE channel_id=?').run(id);
  return Number(db.prepare('DELETE FROM notify_channels WHERE id=?').run(id).changes ?? 0) > 0;
}

// ————————————————————————————————————————————————————————
// 发送
// ————————————————————————————————————————————————————————

export type SendResult =
  | { ok: true }
  | {
      ok: false;
      error: string;
      /** 对方要求至少等这么久，毫秒 */
      retryAfterMs?: number;
      /** 对方收到了但拒收，再发一次结果也一样 */
      rejected?: boolean;
    };

const SEND_TIMEOUT_MS = 10_000;
/** 响应只用来判断成败，读这么多足够了。对面若是个无限流，不能陪它读下去 */
const MAX_RESPONSE = 64 * 1024;

const NETWORK_ERRORS: Record<string, string> = {
  ENOTFOUND: '域名解析不到',
  EAI_AGAIN: '域名解析暂时失败',
  ECONNREFUSED: '连接被拒绝',
  ECONNRESET: '连接被重置',
  ETIMEDOUT: '连接超时',
  UND_ERR_CONNECT_TIMEOUT: '连接超时',
  EHOSTUNREACH: '网络不可达',
  ENETUNREACH: '网络不可达',
  CERT_HAS_EXPIRED: '对方的证书已过期',
  DEPTH_ZERO_SELF_SIGNED_CERT: '对方用的是自签证书',
  SELF_SIGNED_CERT_IN_CHAIN: '对方用的是自签证书',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '对方的证书校验不过',
  ERR_TLS_CERT_ALTNAME_INVALID: '对方的证书和域名对不上',
};

/** 只用错误码说话。原始的错误文字里可能带着完整地址 */
function describeFetchError(err: unknown): string {
  const e = err as { name?: string; cause?: { code?: string; message?: string } };
  if (e?.name === 'TimeoutError') return `${SEND_TIMEOUT_MS / 1000} 秒内没有响应`;
  // fetch 规范禁了一批端口（6000、6667 之类），连都不会去连
  if (e?.cause?.message === 'bad port') return '这个端口不允许用来发 HTTP 请求，换一个';
  const code = e?.cause?.code ?? '';
  return NETWORK_ERRORS[code] ?? (code ? `请求失败（${code}）` : '请求失败');
}

/** 把凭据从对方返回的文字里抹掉。对面把请求原样回显是很常见的调试写法 */
function scrub(message: string, secrets: string[]): string {
  let out = message;
  for (const s of secrets) {
    if (!s) continue;
    for (const form of [s, encodeURIComponent(s)]) out = out.split(form).join('***');
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, 200);
}

async function readLimited(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < MAX_RESPONSE) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function post(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; json: Record<string, unknown> | null; retryAfter: number }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', 'user-agent': 'Sonar', ...headers },
    body: JSON.stringify(body),
    // 不跟随跳转：跳转目标是对方说了算的，跟过去等于把告警内容送到没配置过的地方
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  return {
    status: res.status,
    json: parseJson(await readLimited(res)),
    retryAfter: Number(res.headers.get('retry-after')) || 0,
  };
}

async function sendTelegram(c: TelegramConfig, notes: AlertNote[], timeoutMs: number): Promise<SendResult> {
  const { status, json, retryAfter } = await post(
    `${c.apiBase || 'https://api.telegram.org'}/bot${c.token}/sendMessage`,
    {
      chat_id: c.chatId,
      // 纯文本，不带 parse_mode：机器名里一个下划线就足以让 Markdown 解析失败、整条被拒
      text: composeMessage(notes).text,
      ...(c.threadId ? { message_thread_id: Number(c.threadId) } : {}),
    },
    {},
    timeoutMs,
  );
  if (status === 200 && json?.ok === true) return { ok: true };

  const description = typeof json?.description === 'string' ? json.description : '';
  const wait = Number((json?.parameters as { retry_after?: number } | undefined)?.retry_after) || retryAfter;
  return {
    ok: false,
    error: scrub(description ? `Telegram 返回：${description}` : `Telegram 返回 HTTP ${status}`, [c.token]),
    ...(wait > 0 ? { retryAfterMs: wait * 1000 } : {}),
  };
}

/** 逐个字符串替换占位符。先解析再替换，告警文字里的引号和换行就不会把 JSON 撑坏 */
function fillTemplate(value: unknown, vars: { title: string; text: string }): unknown {
  if (typeof value === 'string') {
    return value.replace(/\{\{(title|text)\}\}/g, (_, k: 'title' | 'text') => vars[k]);
  }
  if (Array.isArray(value)) return value.map((v) => fillTemplate(v, vars));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillTemplate(v, vars)]));
  }
  return value;
}

/**
 * HTTP 200 不等于送达。
 *
 * 飞书、钉钉、企业微信拒收时照样回 200，错误写在 body 里。只看状态码的话，
 * 点"发测试"会显示成功而群里什么都没有 —— 这比报错更糟。
 * code 为 0 或 2xx 都算成功：PushPlus、Bark 的成功码就是 200。
 */
function rejectedInBody(json: Record<string, unknown> | null): string | null {
  if (!json) return null;
  const { errcode, code } = json;
  const bad =
    typeof errcode === 'number' && errcode !== 0
      ? errcode
      : typeof code === 'number' && code !== 0 && !(code >= 200 && code < 300)
        ? code
        : null;
  if (bad === null) return null;
  const why = [json.errmsg, json.msg, json.message].find((v) => typeof v === 'string') as string | undefined;
  return `对方拒收（${bad}）${why ? `：${why}` : ''}`;
}

async function sendWebhook(c: WebhookConfig, notes: AlertNote[], timeoutMs: number): Promise<SendResult> {
  const message = composeMessage(notes);
  const body = c.template
    ? fillTemplate(JSON.parse(c.template), message)
    : { source: 'sonar', panel: getSettings().panelName, ...message, ts: Date.now(), alerts: notes };

  const { status, json, retryAfter } = await post(
    c.url,
    body,
    c.authorization ? { authorization: c.authorization } : {},
    timeoutMs,
  );
  if (status >= 200 && status < 300) {
    const rejected = rejectedInBody(json);
    if (!rejected) return { ok: true };
    return { ok: false, error: scrub(rejected, [c.url, c.authorization]), rejected: true };
  }
  return {
    ok: false,
    error: status >= 300 && status < 400 ? `对方要求跳转（HTTP ${status}），请直接填跳转后的地址` : `对方返回 HTTP ${status}`,
    ...(retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
  };
}

async function send(row: ChannelRow, notes: AlertNote[], timeoutMs = SEND_TIMEOUT_MS): Promise<SendResult> {
  try {
    const config = JSON.parse(row.config);
    return row.kind === 'telegram'
      ? await sendTelegram(config, notes, timeoutMs)
      : await sendWebhook(config, notes, timeoutMs);
  } catch (err) {
    return { ok: false, error: describeFetchError(err) };
  }
}

function recordOk(id: string, now: number): void {
  db.prepare(
    `UPDATE notify_channels
     SET last_ok_at=?, last_error='', last_error_at=0, fail_count=0, next_at=0 WHERE id=?`,
  ).run(now, id);
}

/** 发一条测试消息。直接发，不进发件箱 —— 点按钮的人就在等结果 */
export async function testChannel(id: string, timeoutMs?: number): Promise<SendResult> {
  const row = rowOf(id);
  if (!row) throw new ChannelError('这个渠道已经不在了', 404);
  const now = Date.now();
  const result = await send(
    row,
    [
      {
        kind: 'test',
        level: 'info',
        status: 'firing',
        nodeId: '',
        nodeName: '',
        message: '看到这条消息，说明告警推送已经接通',
        ts: now,
      },
    ],
    timeoutMs,
  );
  if (result.ok) recordOk(id, now);
  else {
    db.prepare('UPDATE notify_channels SET last_error=?, last_error_at=? WHERE id=?').run(result.error, now, id);
  }
  return result;
}

// ————————————————————————————————————————————————————————
// 发件箱
// ————————————————————————————————————————————————————————

/** 第 n 次失败之后等多久。末项会一直用下去 */
const BACKOFF_MS = [30_000, 120_000, 600_000, 3_600_000];
/** 超过一天还没送出去的告警不再发：那时它早已不是"现在的状况" */
const MAX_AGE_MS = 86_400_000;
/** 连续失败到第几次才往事件流里说一声。一次超时不值得惊动人 */
const REPORT_AT_FAILURE = 3;

/** 放进发件箱。不传 channelId 就是所有启用的渠道 */
export function enqueueNotes(notes: AlertNote[], channelId?: string): void {
  if (notes.length === 0) return;
  const targets = db
    .prepare('SELECT id FROM notify_channels WHERE enabled=1 AND (? IS NULL OR id = ?)')
    .all(channelId ?? null, channelId ?? null) as Array<{ id: string }>;
  const put = db.prepare('INSERT INTO notify_outbox (channel_id,notes,created_at) VALUES (?,?,?)');
  for (const t of targets) put.run(t.id, JSON.stringify(notes), Date.now());
}

let flushing = false;

/**
 * 把发件箱里到点的都发出去。返回需要让人知道的失败数。
 *
 * 同一个渠道积压的几批合成一条发：断网半小时后恢复，补来的应该是一条汇总，
 * 而不是把那半小时里的每一声都重放一遍。
 */
export async function flushOutbox(opts: { now?: number; timeoutMs?: number } = {}): Promise<number> {
  // 上一轮可能还卡在某个超时里。重入会把同一批发两次
  if (flushing) return 0;
  flushing = true;
  try {
    const now = opts.now ?? Date.now();
    const stale = db.prepare('DELETE FROM notify_outbox WHERE created_at < ?').run(now - MAX_AGE_MS);
    const due = db
      .prepare(
        `SELECT * FROM notify_channels c
         WHERE enabled=1 AND next_at <= ?
           AND EXISTS (SELECT 1 FROM notify_outbox o WHERE o.channel_id = c.id)`,
      )
      .all(now) as unknown as ChannelRow[];
    const failures = await Promise.all(due.map((row) => deliver(row, now, opts.timeoutMs)));
    return failures.filter(Boolean).length + (Number(stale.changes ?? 0) > 0 ? 1 : 0);
  } finally {
    flushing = false;
  }
}

/** 返回 true 表示这次失败值得告诉人 */
async function deliver(row: ChannelRow, now: number, timeoutMs?: number): Promise<boolean> {
  const batch = db
    .prepare('SELECT id, notes FROM notify_outbox WHERE channel_id=? ORDER BY id LIMIT 50')
    .all(row.id) as Array<{ id: number; notes: string }>;
  const notes = batch.flatMap((b) => JSON.parse(b.notes) as AlertNote[]);
  const result = await send(row, notes, timeoutMs);

  // 只删这次发的。等响应的几秒里可能又进来了新的
  const drop = () => {
    const del = db.prepare('DELETE FROM notify_outbox WHERE id=?');
    for (const b of batch) del.run(b.id);
  };

  if (result.ok) {
    drop();
    recordOk(row.id, now);
    return false;
  }

  // 对方明确拒收这条内容，重发多少次都一样，只会每小时骚扰它一遍
  if (result.rejected) drop();
  const fails = result.rejected ? 0 : row.fail_count + 1;
  const wait = result.rejected
    ? 0
    : Math.max(BACKOFF_MS[Math.min(fails, BACKOFF_MS.length) - 1]!, result.retryAfterMs ?? 0);
  // 带上 updated_at：等响应的这几秒里有人改了配置的话，这次失败说的是旧配置，不能拿来罚新的
  db.prepare(
    `UPDATE notify_channels SET last_error=?, last_error_at=?, fail_count=?, next_at=?
     WHERE id=? AND updated_at=?`,
  ).run(result.error, now, fails, fails > 0 ? now + wait : 0, row.id, row.updated_at);
  return result.rejected === true || fails === REPORT_AT_FAILURE;
}
