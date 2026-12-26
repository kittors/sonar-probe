import { useEffect, useState } from 'react';

import { api, ApiError, type ProbeInput, type ProbeKind, type ProbeTarget } from '../lib/api';
import { ago } from '../lib/format';
import { useAsync, useLive } from '../lib/live';
import {
  AGENT_STATE_NOTE,
  certLeft,
  intervalText,
  lossText,
  lossTone,
  msText,
  PROBE_KIND_LABEL,
  SITE_STATE,
} from '../lib/probes';
import { IconEdit, IconNetwork, IconPlus, IconTrash } from './icons';
import { TextInput } from './Input';
import { Modal } from './Modal';
import { Tooltip } from './Tooltip';
import { Alert, Checkbox, Chip, EmptyState, Field, FieldRow, SectionCard, Segmented, Skeleton } from './ui';

/** 管理后台的「探测」：测哪些地址、由谁来测、多久测一次 */

const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

const KIND_HINT: Record<ProbeKind, string> = {
  icmp: '由各台机器去 ping，看线路的延迟和丢包。每轮发 5 个包。',
  tcp: '由各台机器去连这个端口，看建立连接要多久。对方不回 ping 时用它。每轮连 5 次。',
  http: '由面板所在的机器定时打开，看能不能访问、证书还剩多久。状态码小于 400 算正常，不跟随跳转。',
};

export function ProbeTargets() {
  const list = useAsync(() => api.probes(), []);
  const [editing, setEditing] = useState<ProbeTarget | 'new' | null>(null);
  const [removing, setRemoving] = useState<ProbeTarget | null>(null);
  const [error, setError] = useState('');

  const { reload } = list;
  useEffect(() => {
    const t = setInterval(reload, 15_000);
    return () => clearInterval(t);
  }, [reload]);

  async function act(run: () => Promise<unknown>) {
    setError('');
    try {
      await run();
    } catch (e) {
      setError(message(e, '操作失败'));
    }
    reload();
  }

  const targets = list.data ?? [];

  return (
    <SectionCard
      title="探测目标"
      subtitle="线路的结果在每台机器的「线路」里，网址的结果在机器概览里"
      padded={false}
      actions={
        <button className="ds-btn ds-btn-primary ds-btn-s" onClick={() => setEditing('new')}>
          <IconPlus size={12} />
          添加目标
        </button>
      }
    >
      {(error || list.error) && (
        <div className="ds-card-body" style={{ paddingBottom: 0 }}>
          <Alert title={error ? '操作失败' : '读取探测目标失败'}>{error || list.error}</Alert>
        </div>
      )}

      {list.loading && !list.data ? (
        <div className="ds-card-body">
          <Skeleton height={56} />
        </div>
      ) : targets.length === 0 && !list.error ? (
        <EmptyState
          icon={<IconNetwork size={20} />}
          title="还没有探测目标"
          hint="可以测线路的延迟和丢包，也可以盯着网站能不能打开、证书什么时候到期。"
        />
      ) : (
        targets.map((t) => (
          <TargetRow
            key={t.id}
            target={t}
            onToggle={() => void act(() => api.updateProbe(t.id, { enabled: !t.enabled }))}
            onEdit={() => setEditing(t)}
            onRemove={() => setRemoving(t)}
          />
        ))
      )}

      {editing && (
        <TargetDialog
          target={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}

      {removing && (
        <Modal
          title="删除探测目标"
          subtitle={removing.name}
          onClose={() => setRemoving(null)}
          width={420}
          icon={<IconTrash size={16} />}
          footer={
            <>
              <span style={{ flex: 1 }} />
              <button className="ds-btn ds-btn-ghost" onClick={() => setRemoving(null)}>
                取消
              </button>
              <button
                className="ds-btn ds-btn-danger"
                onClick={() => {
                  const { id } = removing;
                  setRemoving(null);
                  void act(() => api.deleteProbe(id));
                }}
              >
                删除
              </button>
            </>
          }
        >
          <Alert tone="danger" title="这一步不可撤销">
            它的全部历史会一起删掉。只是暂时不想测的话，停用就够了，历史会留着。
          </Alert>
        </Modal>
      )}
    </SectionCard>
  );
}

function TargetRow({
  target: t,
  onToggle,
  onEdit,
  onRemove,
}: {
  target: ProbeTarget;
  onToggle: () => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const address = t.kind === 'http' ? t.url : t.kind === 'tcp' ? `${t.host} 端口 ${t.port}` : t.host;
  const who = t.kind === 'http' ? '面板测' : t.allNodes ? '全部机器' : `${t.nodeIds.length} 台机器`;

  return (
    <div
      className="ds-card-body"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        paddingBlock: 12,
        borderBottom: '1px solid var(--ds-border)',
        flexWrap: 'wrap',
      }}
    >
      <div style={{ flex: '1 1 260px', minWidth: 0, opacity: t.enabled ? 1 : 0.55 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="ds-text-body-sm" style={{ fontWeight: 500, color: 'var(--ds-text-primary)' }}>
            {t.name}
          </span>
          <Chip>{PROBE_KIND_LABEL[t.kind]}</Chip>
          {!t.enabled && <Chip>已停用</Chip>}
        </div>
        <div className="ds-text-caption text-ds-description" style={{ marginTop: 3, overflowWrap: 'anywhere' }}>
          {address} · {who} · 每 {intervalText(t.intervalSeconds)}
        </div>
        {t.enabled && (
          <div className="ds-text-caption" style={{ marginTop: 3, overflowWrap: 'anywhere' }}>
            {t.kind === 'http' ? <SiteResult target={t} /> : <LineResults target={t} />}
          </div>
        )}
      </div>

      <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
        <button className="ds-btn ds-btn-ghost ds-btn-s" onClick={onToggle}>
          {t.enabled ? '停用' : '启用'}
        </button>
        <Tooltip content="编辑">
          <button className="ds-btn ds-btn-ghost ds-btn-s" onClick={onEdit} aria-label={`编辑 ${t.name}`}>
            <IconEdit size={12} />
          </button>
        </Tooltip>
        <Tooltip content="删除">
          <button
            className="ds-btn ds-btn-ghost ds-btn-s"
            style={{ color: 'var(--color-danger)' }}
            onClick={onRemove}
            aria-label={`删除 ${t.name}`}
          >
            <IconTrash size={12} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

function SiteResult({ target: t }: { target: ProbeTarget }) {
  const s = t.site;
  if (!s || s.state === 'pending') return <span className="text-ds-description">还没测，几秒后就有结果</span>;
  const cert = certLeft(s.certExpiresAt);
  return (
    <span className="text-ds-description">
      <span style={{ color: s.state === 'up' ? 'var(--color-ok)' : `var(--color-${SITE_STATE[s.state].tone})` }}>
        {s.state === 'up' ? `正常 ${s.status}` : `${SITE_STATE[s.state].text}：${s.error}`}
      </span>
      {s.state === 'up' && ` · ${msText(s.ms)}`}
      {cert && (
        <>
          {' · 证书'}
          <span style={{ color: cert.color }}>{cert.text === '已过期' ? '已过期' : `还剩 ${cert.text}`}</span>
        </>
      )}
      {` · ${ago(s.checkedAt)}`}
    </span>
  );
}

/** 一个目标可能由几十台机器在测，全列出来就没法看了。有问题的排前面，剩下的只报个数 */
const MAX_SHOWN = 8;

function LineResults({ target: t }: { target: ProbeTarget }) {
  const { nodes } = useLive();
  if (t.results.length === 0) return <span className="text-ds-description">还没有机器在测它</span>;

  const offline = new Set(nodes.filter((n) => n.status === 'offline').map((n) => n.id));
  const rows = t.results
    .map((r) => {
      // 失联的机器只剩断线前的旧结果，照样列出来会被当成现在的
      if (offline.has(r.nodeId)) return { r, rank: 2, text: '离线', color: 'var(--ds-text-description)' };
      if (r.state !== 'ready') return { r, rank: 1, text: AGENT_STATE_NOTE[r.state].short, color: 'var(--color-warn)' };
      if (!r.ts) return { r, rank: 2, text: '等结果', color: undefined };
      if (r.ms == null) return { r, rank: 0, text: r.error || '没有回应', color: 'var(--color-danger)' };
      const lossy = (r.loss ?? 0) > 0;
      return {
        r,
        rank: lossy ? 1 : 3,
        text: msText(r.ms) + (lossy ? ` 丢 ${lossText(r.loss)}` : ''),
        color: lossTone(r.loss),
      };
    })
    .sort((a, b) => a.rank - b.rank);

  return (
    <span className="text-ds-description" style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 14px' }}>
      {rows.slice(0, MAX_SHOWN).map(({ r, text, color }) => (
        <span key={r.nodeId}>
          {r.nodeName} <span style={{ color: color ?? 'var(--ds-text-secondary)' }}>{text}</span>
        </span>
      ))}
      {rows.length > MAX_SHOWN && <span>还有 {rows.length - MAX_SHOWN} 台</span>}
    </span>
  );
}

function TargetDialog({
  target,
  onClose,
  onSaved,
}: {
  target: ProbeTarget | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const isNew = target === null;
  const { nodes } = useLive();
  const [kind, setKind] = useState<ProbeKind>(target?.kind ?? 'icmp');
  const [name, setName] = useState(target?.name ?? '');
  const [host, setHost] = useState(target?.host ?? '');
  const [port, setPort] = useState(target?.port ? String(target.port) : '');
  const [url, setUrl] = useState(target?.url ?? '');
  const [scope, setScope] = useState<'all' | 'some'>(target && !target.allNodes ? 'some' : 'all');
  const [nodeIds, setNodeIds] = useState<string[]>(target?.nodeIds ?? []);
  const [every, setEvery] = useState(String(target?.intervalSeconds ?? 60));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const http = kind === 'http';

  async function save() {
    setBusy(true);
    setError('');
    const body: ProbeInput = { name, intervalSeconds: Number(every) };
    if (http) body.url = url;
    else {
      body.host = host;
      if (kind === 'tcp') body.port = Number(port);
      body.allNodes = scope === 'all';
      if (scope === 'some') body.nodeIds = nodeIds;
    }
    try {
      await (isNew ? api.createProbe({ ...body, kind }) : api.updateProbe(target.id, body));
      onSaved();
    } catch (e) {
      setError(message(e, '保存失败'));
      setBusy(false);
    }
  }

  return (
    <Modal
      title={isNew ? '添加探测目标' : '编辑探测目标'}
      subtitle={isNew ? undefined : `${PROBE_KIND_LABEL[kind]} · 类型不能改，要换就删掉重建`}
      onClose={onClose}
      width={560}
      footer={
        <>
          <span style={{ flex: 1 }} />
          <button className="ds-btn ds-btn-ghost" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="ds-btn ds-btn-primary" onClick={() => void save()} disabled={busy}>
            {busy ? '保存中…' : '保存'}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {error && <Alert title="没保存成功">{error}</Alert>}

        <div>
          {isNew && (
            // 包一层是为了不被竖排的 flex 拉满整行
            <div style={{ display: 'flex', marginBottom: 8 }}>
              <Segmented
                value={kind}
                onChange={setKind}
                ariaLabel="探测类型"
                options={[
                  { value: 'icmp', label: 'Ping' },
                  { value: 'tcp', label: 'TCP 端口' },
                  { value: 'http', label: '网址' },
                ]}
              />
            </div>
          )}
          <p className="ds-text-caption text-ds-description" style={{ margin: 0 }}>
            {KIND_HINT[kind]}
          </p>
        </div>

        <Field label="名称" required hint="看得到线路的人都能看到名称；地址只有能管理探测的人看得到">
          <TextInput
            value={name}
            maxLength={40}
            placeholder={http ? '官网' : '上海电信'}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>

        {http ? (
          <Field label="网址" required>
            <TextInput type="url" value={url} placeholder="https://example.com/" onChange={(e) => setUrl(e.target.value)} />
          </Field>
        ) : (
          <FieldRow>
            <Field label="地址" grow required hint="域名或 IP">
              <TextInput value={host} placeholder="example.com" onChange={(e) => setHost(e.target.value)} />
            </Field>
            {kind === 'tcp' && (
              <Field label="端口" width={120} required>
                <TextInput value={port} inputMode="numeric" placeholder="443" onChange={(e) => setPort(e.target.value)} />
              </Field>
            )}
          </FieldRow>
        )}

        {/* 这两组是分段控件，不套 Field：它是 <label>，点标题会误触第一个选项 */}
        <Group label="多久测一次">
          <Segmented
            value={every}
            onChange={setEvery}
            ariaLabel="探测间隔"
            options={['30', '60', '120', '300'].map((s) => ({ value: s, label: intervalText(Number(s)) }))}
          />
        </Group>

        {!http && (
          <Group label="由哪些机器测">
            <Segmented
              value={scope}
              onChange={setScope}
              ariaLabel="机器范围"
              options={[
                { value: 'all', label: '全部机器' },
                { value: 'some', label: '指定机器', count: scope === 'some' ? nodeIds.length : undefined },
              ]}
            />
            <p className="ds-text-caption text-ds-description" style={{ margin: '8px 0 0' }}>
              {scope === 'all' ? '以后新接入的机器也会自动测它。' : '只有勾选的机器会测。'}
            </p>
            {scope === 'some' && (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
                  gap: 10,
                  marginTop: 12,
                }}
              >
                {nodes.map((n) => (
                  <Checkbox
                    key={n.id}
                    checked={nodeIds.includes(n.id)}
                    onChange={(on) => setNodeIds((ids) => (on ? [...ids, n.id] : ids.filter((x) => x !== n.id)))}
                    label={n.name}
                  />
                ))}
              </div>
            )}
          </Group>
        )}
      </div>
    </Modal>
  );
}

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div role="group" aria-label={label}>
      <span
        className="ds-text-body-sm"
        style={{ display: 'block', marginBottom: 6, fontWeight: 500, color: 'var(--ds-text-secondary)' }}
      >
        {label}
      </span>
      {children}
    </div>
  );
}
