import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 安装脚本里"重启后仍然生效"的那部分。
 *
 * 整个脚本要 root 和 systemd，没法在这里跑；但出过事故的恰好是几个纯文件操作的
 * 函数，它们收一个根目录参数，指到临时目录就能照原样执行。
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = join(ROOT, 'scripts/install-agent.sh');
const source = readFileSync(SCRIPT, 'utf8');

/** 从脚本里原样抠出一个函数。抠不到就让测试失败，而不是悄悄测一份过时的拷贝 */
function fn(name: string): string {
  const m = source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm'));
  assert.ok(m, `install-agent.sh 里找不到 ${name}()`);
  return m[0];
}

const PRELUDE = ['persist_conntrack', 'conntrack_persisted', 'conntrack_overridden'].map(fn).join('\n\n');

function run(body: string, root: string) {
  return spawnSync('bash', ['-c', `set -euo pipefail\n${PRELUDE}\n${body}`, 'bash', root], {
    encoding: 'utf8',
  });
}

function fakeRoot(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'sonar-install-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const persisted = (root: string) => run('conntrack_persisted "$1"', root).status === 0;

test('持久化同时写下模块加载和开关两个文件，缺一不可', () => {
  const root = fakeRoot();
  assert.equal(persisted(root), false, '空系统不该被判成已持久化');

  const r = run('persist_conntrack "$1"', root);
  assert.equal(r.status, 0, r.stderr);

  const modules = readFileSync(join(root, 'etc/modules-load.d/sonar-conntrack.conf'), 'utf8');
  assert.match(modules, /^nf_conntrack$/m, '必须在 systemd-sysctl 之前把模块加载好');
  const sysctl = readFileSync(join(root, 'etc/sysctl.d/99-sonar-conntrack.conf'), 'utf8');
  assert.match(sysctl, /^net\.netfilter\.nf_conntrack_acct = 1$/m);
  assert.equal(persisted(root), true);
});

test('只有 sysctl 文件不算持久化 —— bwg 和 hk-155 重启后失效就是这种', () => {
  const root = fakeRoot({
    'etc/sysctl.d/99-sonar-conntrack.conf': 'net.netfilter.nf_conntrack_acct = 1\n',
    'etc/modules-load.d/modules.conf': '# /etc/modules: kernel modules to load at boot time.\n',
  });
  assert.equal(persisted(root), false);
});

test('认得出别人写的等价配置，不重复要求', () => {
  const root = fakeRoot({
    'etc/modules': 'loop\nnf_conntrack\n',
    'etc/sysctl.conf': 'net/netfilter/nf_conntrack_acct=1\n',
  });
  assert.equal(persisted(root), true);
});

test('只加载了 nf_conntrack_netlink 之类的不能冒充 nf_conntrack', () => {
  const root = fakeRoot({
    'etc/modules-load.d/x.conf': 'nf_conntrack_netlink\n#nf_conntrack\n',
    'etc/sysctl.d/x.conf': 'net.netfilter.nf_conntrack_acct = 1\n',
  });
  assert.equal(persisted(root), false);
});

test('有别的文件把开关关掉时要指出是哪一个', () => {
  const root = fakeRoot({ 'etc/sysctl.conf': 'net.netfilter.nf_conntrack_acct = 0\n' });
  assert.equal(run('persist_conntrack "$1"', root).status, 0);
  assert.match(run('conntrack_overridden "$1"', root).stdout, /etc\/sysctl\.conf/);
});

test('--check-only 走不到任何会改系统的分支', () => {
  // 早先的写法只看 ENSURE_CT（默认开），于是"只检查"会真的去改 sysctl、装 nftables 规则
  for (const m of source.matchAll(/^if \[ "\$ENSURE_CT" -eq 1 \].*$/gm)) {
    assert.match(m[0], /"\$CHECK_ONLY" -eq 0/, m[0]);
  }
});

test('面板分发给新机器的就是这一份脚本，不是旧拷贝', () => {
  const served = readFileSync(join(ROOT, 'apps/dashboard/public/install-agent.sh'), 'utf8');
  assert.equal(served, source);
});

test('脚本语法正确', () => {
  execFileSync('bash', ['-n', SCRIPT]);
});
