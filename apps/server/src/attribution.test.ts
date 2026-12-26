import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/*
 * 归因可用性。
 *
 * 归因坏掉时只是一张空榜，没有任何报错。这里锁住的是"坏了一定有人说"：
 * 采集端说得出原因的照实转述，说不出的由面板推断，两边的原因代码不许漂移。
 */

const NODE = 'attr-node';
let dir: string;
let db: import('node:sqlite').DatabaseSync;
let ingest: typeof import('./agent-ingest.js');
let store: typeof import('./store.js');
let attr: typeof import('./attribution.js');
let view: typeof import('./node-view.js');

let total = 0;
function report(extra: Record<string, unknown> = {}) {
  total += 1000;
  ingest.ingestReport(
    { nodeId: NODE, metric: { cpu: 1, netRxTotal: total, netTxTotal: 0 }, ...extra } as never,
    '',
  );
}
const service = { service: 'nginx', rx: 10, tx: 10, conns: 1 };
const current = () => store.getNodeState(NODE)!.attribution;
const events = () => store.listEvents(50, NODE).map((e) => e.message);
function register(version: string) {
  ingest.registerAgentNode({ id: NODE, name: '归因测试机', agentVersion: version });
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sonar-attribution-'));
  process.env.SONAR_DB = join(dir, 'test.db');
  db = (await import('./db.js')).db;
  ingest = await import('./agent-ingest.js');
  store = await import('./store.js');
  attr = await import('./attribution.js');
  view = await import('./node-view.js');
  register('0.3.0');
});

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('采集端会报的每个原因，面板都有对应的说明', () => {
  const go = readFileSync(new URL('../../../agent/attribution_status.go', import.meta.url), 'utf8');
  const codes = [...go.matchAll(/^\s*reason[A-Z]\w*\s*=\s*"([a-z_]+)"/gm)].map((m) => m[1]!);
  assert.ok(codes.length >= 8, `从 Go 源码里只解析到 ${codes.length} 个原因，正则可能失配了`);
  assert.deepEqual([...codes].sort(), [...attr.AGENT_REASONS].sort());
  for (const code of codes) {
    const t = attr.reasonText(code);
    assert.ok(t.title && t.hint, `${code} 没有说明文字`);
  }
});

test('采集端说归因不可用：状态、原因、修复命令、事件都要出现', () => {
  report({ attribution: { ok: false, reason: 'acct_off' } });
  const a = current()!;
  assert.equal(a.state, 'unavailable');
  assert.equal(a.reason, 'acct_off');
  assert.match(a.title, /字节计数没开/);
  assert.ok(a.commands.some((c) => c.includes('modules-load.d')), '修复命令必须包含开机加载模块，否则重启又失效');
  assert.ok(a.since > 0);
  assert.equal(events().filter((m) => m.includes('流量归因不可用')).length, 1);
});

test('状态没变时不重复记事件，也不重置开始时间', () => {
  const since = current()!.since;
  report({ attribution: { ok: false, reason: 'acct_off' } });
  report({ attribution: { ok: false, reason: 'acct_off', detail: '12 条连接' } });
  assert.equal(current()!.since, since);
  assert.equal(current()!.detail, '12 条连接');
  assert.equal(events().filter((m) => m.includes('流量归因不可用')).length, 1);
});

test('恢复后变回正常，并留下一条恢复事件', () => {
  report({ attribution: { ok: true }, attributionDelta: true, services: [service] });
  assert.equal(current()!.state, 'ok');
  assert.ok(events().some((m) => m.includes('流量归因已恢复')));
});

test('不认识的原因代码不能被当成正常', () => {
  report({ attribution: { ok: false, reason: 'brand_new_reason', detail: 'x' } });
  const a = current()!;
  assert.equal(a.state, 'unavailable');
  assert.match(a.detail, /brand_new_reason/);
});

test('0.2.x 不带状态：近一天有数据算正常，没有就明说"太旧说不出原因"', () => {
  register('0.2.1');
  db.prepare('UPDATE nodes SET attribution_data_at=0 WHERE id=?').run(NODE);
  report();
  assert.equal(current()!.state, 'unknown');
  assert.equal(current()!.reason, 'agent_outdated');

  report({ attributionDelta: true, services: [service] });
  assert.equal(current()!.state, 'ok');

  // 离线很久的机器以最后一次上报为准，不能因为"现在"离得远就翻成异常
  const longAgo = Date.now() - 10 * 86_400_000;
  db.prepare('UPDATE nodes SET attribution_data_at=?, agent_last_report=? WHERE id=?').run(longAgo, longAgo, NODE);
  assert.equal(current()!.state, 'ok');
});

test('0.1.0 报的是快照：数据被丢弃，状态要稳定，不随空闲的几拍来回跳', () => {
  register('0.1.0');
  report({ services: [service] });
  assert.equal(current()!.reason, 'agent_snapshot');
  const since = current()!.since;
  report();
  report({ services: [service] });
  assert.equal(current()!.reason, 'agent_snapshot');
  assert.equal(current()!.since, since);

  // 升级之后旧结论作废
  register('0.3.0');
  report({ attribution: { ok: true } });
  assert.equal(current()!.state, 'ok');
});

test('没上报过的机器和虚构机器不下结论', () => {
  const base = { state: '', reason: '', detail: '', since: 0, dataAt: 0 };
  assert.equal(attr.attributionOf({ ...base, source: 'agent', agentLastReport: 0 }), null);
  assert.equal(attr.attributionOf({ ...base, source: 'sim', agentLastReport: 5 }), null);
});

test('没有归因查看权限的人拿不到原因', () => {
  report({ attribution: { ok: false, reason: 'acct_off' } });
  const node = store.getNodeState(NODE)!;
  assert.equal(view.sanitizeNode(node, new Set(['node:view'] as never)).attribution, null);
  assert.equal(
    view.sanitizeNode(node, new Set(['traffic:services'] as never)).attribution!.reason,
    'acct_off',
  );
});
