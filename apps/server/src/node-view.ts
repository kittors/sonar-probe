/**
 * 按权限裁剪发出去的节点数据。
 *
 * 单独成文件是为了能不启动服务就测到它 —— 漏裁一个字段不会报错，
 * 只会让没有权限的人在开发者工具里看见本不该看见的东西。
 */

import type { Capability } from './permissions.js';
import type { NodeState } from './types.js';

export function maskIp(addr: string): string {
  if (addr.includes(':')) {
    const seg = addr.split(':');
    return seg.slice(0, 2).join(':') + ':****';
  }
  const p = addr.split('.');
  if (p.length !== 4) return addr;
  return `${p[0]}.${p[1]}.*.*`;
}

/**
 * 按权限裁剪节点数据。
 *
 * 没有 node:full_ip 的人不该拿到完整地址 —— 前端打码不算数，
 * 只要接口返回了原值，打开开发者工具就能看到。
 */
export function sanitizeNode(node: NodeState, caps: Set<Capability>): NodeState {
  const out = caps.has('node:full_ip') ? { ...node } : { ...node, ip: maskIp(node.ip) };
  if (!caps.has('node:hardware')) {
    out.cpuModel = '';
    out.kernel = '';
    out.os = out.os.split(' ')[0] ?? out.os;
  }
  // 看不到归因数据的人也不需要知道它为什么是空的，何况原因里带着内核配置
  if (!caps.has('traffic:services') && !caps.has('traffic:peers')) out.attribution = null;
  return out;
}

export function sanitizeNodes(nodes: NodeState[], caps: Set<Capability>): NodeState[] {
  return nodes.map((n) => sanitizeNode(n, caps));
}
