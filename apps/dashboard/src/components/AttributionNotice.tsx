import { useEffect, useState } from 'react';
import type { AttributionInfo } from '../lib/types';
import { IconAlert, IconCheck, IconCopy } from './icons';
import { Tooltip } from './Tooltip';
import { Alert } from './ui';

/**
 * 归因不可用的提示。
 *
 * 归因坏掉时排行榜只是空的，和"这台机器很闲"长得一样，所以卡片和详情页都要明说。
 * 有没有资格看到由服务端决定：没有归因权限的人拿到的 attribution 恒为 null。
 */

/** 开关刚打开、等新连接的那几分钟会自己好，不在卡片上占位置，只在详情页说明 */
export function attributionBroken(a: AttributionInfo | null): a is AttributionInfo {
  return a != null && a.state !== 'ok' && a.reason !== 'no_counters';
}

/** 卡片和列表上的小标记。原因放提示里，点进详情有修复步骤 */
export function AttributionFlag({ info }: { info: AttributionInfo | null }) {
  if (!attributionBroken(info)) return null;
  return (
    <Tooltip content={`流量归因不可用：${info.title}。进详情页的「流量」查看怎么修`} maxWidth={300}>
      <span className="ds-attr-flag">
        <IconAlert size={12} />
        归因不可用
      </span>
    </Tooltip>
  );
}

/** 详情页里的完整说明：为什么、从什么时候起、怎么修 */
export function AttributionNotice({ info }: { info: AttributionInfo | null }) {
  if (!info || info.state === 'ok') return null;
  const pending = info.reason === 'no_counters';
  return (
    <div style={{ marginBottom: 14 }}>
      <Alert tone={pending ? 'info' : 'warn'} title={pending ? info.title : `归因不可用：${info.title}`}>
        {info.hint}
        {info.detail && (
          <div className="ds-text-caption" style={{ marginTop: 6, overflowWrap: 'anywhere' }}>
            采集端报告：{info.detail}
          </div>
        )}
        {info.commands.length > 0 && <Commands lines={info.commands} />}
        {info.since > 0 && (
          <div className="ds-text-caption text-ds-description" style={{ marginTop: 6 }}>
            自 {new Date(info.since).toLocaleString('zh-CN', { hour12: false })} 起
          </div>
        )}
      </Alert>
    </div>
  );
}

function Commands({ lines }: { lines: string[] }) {
  const text = lines.join('\n');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(t);
  }, [copied]);

  return (
    <div style={{ marginTop: 10 }}>
      <div
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}
      >
        <span className="ds-text-caption text-ds-description">在那台机器上以 root 执行</span>
        <button
          type="button"
          className="ds-btn ds-btn-ghost ds-btn-s"
          onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}
        >
          {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className="ds-enroll-cmd">{text}</pre>
    </div>
  );
}
