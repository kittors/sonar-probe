/**
 * 网络错误码翻成人话。推送和网址探测共用一份，同一个毛病在两处不该有两种说法。
 */

const TEXT: Record<string, string> = {
  ENOTFOUND: '域名解析不到',
  EAI_AGAIN: '域名解析暂时失败',
  ECONNREFUSED: '连接被拒绝',
  ECONNRESET: '连接被重置',
  EPIPE: '连接被重置',
  ETIMEDOUT: '连接超时',
  UND_ERR_CONNECT_TIMEOUT: '连接超时',
  EHOSTUNREACH: '网络不可达',
  ENETUNREACH: '网络不可达',
  EADDRNOTAVAIL: '网络不可达',
  EPROTO: 'TLS 握手失败，这个端口可能不是 HTTPS',
  ERR_SSL_WRONG_VERSION_NUMBER: 'TLS 握手失败，这个端口可能不是 HTTPS',
  ERR_SSL_PACKET_LENGTH_TOO_LONG: 'TLS 握手失败，这个端口可能不是 HTTPS',
  CERT_HAS_EXPIRED: '证书已过期',
  CERT_NOT_YET_VALID: '证书还没到生效时间',
  DEPTH_ZERO_SELF_SIGNED_CERT: '用的是自签证书',
  SELF_SIGNED_CERT_IN_CHAIN: '用的是自签证书',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '证书校验不过，可能缺中间证书',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: '证书校验不过，可能缺中间证书',
  ERR_TLS_CERT_ALTNAME_INVALID: '证书和域名对不上',
};

/** 认不出的返回 null，由调用方决定怎么说 */
export function networkErrorText(code: string | undefined): string | null {
  if (!code) return null;
  if (TEXT[code]) return TEXT[code];
  // Node 的 HTTP 解析器报的一整族错误
  return code.startsWith('HPE_') ? '对方回的不是 HTTP' : null;
}
