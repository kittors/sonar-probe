/**
 * 打开一次网址，看它活没活着、证书还剩多久。
 *
 * 用 node:http(s) 而不是 fetch：fetch 拿不到对方的证书，得为了看到期日另开一条 TLS 连接，
 * 而证书有问题时它又只会抛一句"请求失败"，连到期日都读不到。
 */

import http from 'node:http';
import https from 'node:https';
import type { TLSSocket } from 'node:tls';
import { networkErrorText } from './net-errors.js';

export interface SiteCheck {
  ok: boolean;
  /** HTTP 状态码。0 = 没走到那一步 */
  status: number;
  /** 从发起到收到响应头，毫秒 */
  ms: number;
  /** ok 时为空 */
  error: string;
  /** 证书到期时刻。0 = 不是 https，或者没拿到证书 */
  certExpiresAt: number;
}

const TIMEOUT_MS = 10_000;

export function checkSite(rawUrl: string, timeoutMs = TIMEOUT_MS): Promise<SiteCheck> {
  return new Promise((resolve) => {
    const started = performance.now();
    let certExpiresAt = 0;
    let settled = false;

    const finish = (r: { ok: boolean; status?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: r.ok,
        status: r.status ?? 0,
        ms: Math.round((performance.now() - started) * 10) / 10,
        error: r.error ?? '',
        certExpiresAt,
      });
      req.destroy();
    };

    const url = new URL(rawUrl);
    const secure = url.protocol === 'https:';
    const req = (secure ? https : http).request(url, {
      method: 'GET',
      // 每次都是全新的连接：复用旧连接的话，测出来的是"上一次通了"，证书也还是上一次那张
      agent: false,
      headers: { 'user-agent': 'Sonar', accept: '*/*' },
      // 证书不对也先连上，把到期日读出来再判失败。请求里没有任何凭据，不存在泄漏
      ...(secure ? { rejectUnauthorized: false } : {}),
    });
    // 从头到尾一个总时限。只设 socket 空闲超时的话，一秒吐一个字节的对端能把它拖到天荒地老
    const timer = setTimeout(
      () => finish({ ok: false, error: `${Math.round(timeoutMs / 1000)} 秒内没有响应` }),
      timeoutMs,
    );

    req.on('socket', (socket) => {
      if (!secure) return;
      const tls = socket as TLSSocket;
      tls.once('secureConnect', () => {
        const expires = Date.parse(tls.getPeerCertificate().valid_to ?? '');
        if (Number.isFinite(expires)) certExpiresAt = expires;
        if (tls.authorized) return;
        const code = String(tls.authorizationError ?? '');
        finish({ ok: false, error: networkErrorText(code) ?? '证书校验不过' });
      });
    });

    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      // 跳转也算活着，不跟过去：跳到哪是对方说了算的。要测跳转之后的页面，直接填那个地址
      if (status < 400) finish({ ok: true, status });
      else finish({ ok: false, status, error: `返回 HTTP ${status}` });
    });

    req.on('error', (err: NodeJS.ErrnoException & { errors?: NodeJS.ErrnoException[] }) => {
      // 域名有好几个地址时，挨个试过都不通会包成 AggregateError，码在里面那几个上
      const code = err.code ?? err.errors?.[0]?.code;
      finish({ ok: false, error: networkErrorText(code) ?? (code ? `请求失败（${code}）` : '请求失败') });
    });

    req.end();
  });
}
