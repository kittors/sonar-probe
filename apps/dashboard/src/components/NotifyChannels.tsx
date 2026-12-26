import { useState } from 'react';

import { api, ApiError, type ChannelInput, type NotifyChannel } from '../lib/api';
import { ago } from '../lib/format';
import { useAsync } from '../lib/live';
import { IconAlert, IconCheck, IconEdit, IconPlus, IconTrash } from './icons';
import { PasswordInput, TextArea, TextInput } from './Input';
import { Modal } from './Modal';
import { Tooltip } from './Tooltip';
import { Alert, Chip, EmptyState, Field, FieldRow, SectionCard, Segmented, Skeleton } from './ui';

/**
 * 告警推送渠道
 *
 * 不跟着设置页那份草稿走，点保存立刻生效：渠道带凭据，单独存一张表，
 * 而且"保存完马上发一条测试"是配它时唯一靠谱的验证方式，不能等到
 * 翻到页面底部点完总的保存才能试。
 *
 * 已经存下的 token 和地址服务端不会再发回来，这里只看得到末尾几位。
 */

const KIND_LABEL: Record<NotifyChannel['kind'], string> = { telegram: 'Telegram', webhook: 'Webhook' };

/** 点一下就把对应平台要的格式填进去。都是各家机器人的纯文本消息 */
const PRESETS: Array<{ label: string; template: string }> = [
  { label: '飞书', template: '{"msg_type": "text", "content": {"text": "{{text}}"}}' },
  { label: '钉钉 / 企业微信', template: '{"msgtype": "text", "text": {"content": "{{text}}"}}' },
  { label: 'Discord', template: '{"content": "{{text}}"}' },
  { label: 'Slack', template: '{"text": "{{text}}"}' },
];

const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

type TestState = 'busy' | { ok: boolean; error: string };

export function NotifyChannels() {
  const list = useAsync(() => api.notifyChannels(), []);
  const [editing, setEditing] = useState<NotifyChannel | 'new' | null>(null);
  const [removing, setRemoving] = useState<NotifyChannel | null>(null);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [error, setError] = useState('');

  const channels = list.data ?? [];

  async function runTest(id: string) {
    setTests((t) => ({ ...t, [id]: 'busy' }));
    let result: TestState;
    try {
      const r = await api.testNotifyChannel(id);
      result = { ok: r.ok, error: r.error };
    } catch (e) {
      result = { ok: false, error: message(e, '测试请求没发出去') };
    }
    setTests((t) => ({ ...t, [id]: result }));
    list.reload();
  }

  async function act(run: () => Promise<unknown>) {
    setError('');
    try {
      await run();
    } catch (e) {
      setError(message(e, '操作失败'));
    }
    list.reload();
  }

  return (
    <SectionCard
      title="告警推送"
      subtitle="告警除了进事件流，还会发到下面每一个启用的渠道"
      padded={false}
      actions={
        <button className="ds-btn ds-btn-primary ds-btn-s" onClick={() => setEditing('new')}>
          <IconPlus size={12} />
          添加渠道
        </button>
      }
    >
      {(error || list.error) && (
        <div className="ds-card-body" style={{ paddingBottom: 0 }}>
          <Alert title={error ? '操作失败' : '读取渠道失败'}>{error || list.error}</Alert>
        </div>
      )}

      {list.loading && !list.data ? (
        <div className="ds-card-body">
          <Skeleton height={56} />
        </div>
      ) : channels.length === 0 && !list.error ? (
        <EmptyState
          icon={<IconAlert size={20} />}
          title="还没有推送渠道"
          hint="现在告警只会出现在事件流里，没人盯着页面就没人知道。支持 Telegram 和通用 Webhook。"
        />
      ) : (
        channels.map((c) => (
          <ChannelRow
            key={c.id}
            channel={c}
            test={tests[c.id]}
            onTest={() => void runTest(c.id)}
            onToggle={() => void act(() => api.updateNotifyChannel(c.id, { enabled: !c.enabled }))}
            onEdit={() => setEditing(c)}
            onRemove={() => setRemoving(c)}
          />
        ))
      )}

      {editing && (
        <ChannelDialog
          channel={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(saved, isNew) => {
            setEditing(null);
            list.reload();
            // 新渠道存完就试一次。填错了当场知道，而不是等到真出事那天才发现一直没通
            if (isNew) void runTest(saved.id);
          }}
        />
      )}

      {removing && (
        <Modal
          title="删除推送渠道"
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
                  void act(() => api.deleteNotifyChannel(id));
                }}
              >
                删除
              </button>
            </>
          }
        >
          <Alert tone="danger" title="这一步不可撤销">
            凭据会一起删掉，想再用得重新填一遍。只是暂时不想收的话，停用就够了。
          </Alert>
        </Modal>
      )}
    </SectionCard>
  );
}

function ChannelRow({
  channel: c,
  test,
  onTest,
  onToggle,
  onEdit,
  onRemove,
}: {
  channel: NotifyChannel;
  test: TestState | undefined;
  onTest: () => void;
  onToggle: () => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const where = c.telegram
    ? `发到 ${c.telegram.chatId}${c.telegram.threadId ? ` 的话题 ${c.telegram.threadId}` : ''} · Token ${c.telegram.tokenHint}`
    : `${c.webhook?.urlHint ?? ''}${c.webhook?.hasAuthorization ? ' · 带 Authorization' : ''}${c.webhook?.template ? ' · 自定义格式' : ''}`;

  return (
    <div
      // 左右内边距跟着卡片走，窄屏上才能和标题对齐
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
      <div style={{ flex: '1 1 260px', minWidth: 0, opacity: c.enabled ? 1 : 0.55 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="ds-text-body-sm" style={{ fontWeight: 500, color: 'var(--ds-text-primary)' }}>
            {c.name}
          </span>
          <Chip>{KIND_LABEL[c.kind]}</Chip>
          {!c.enabled && <Chip>已停用</Chip>}
        </div>
        <div className="ds-text-caption text-ds-description" style={{ marginTop: 3, overflowWrap: 'anywhere' }}>
          {where}
        </div>
        <div className="ds-text-caption" style={{ marginTop: 3, overflowWrap: 'anywhere' }} aria-live="polite">
          <ChannelStatus channel={c} test={test} />
        </div>
      </div>

      <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
        <button className="ds-btn ds-btn-ghost ds-btn-s" onClick={onTest} disabled={test === 'busy'}>
          {test === 'busy' ? '发送中…' : '发测试'}
        </button>
        <button className="ds-btn ds-btn-ghost ds-btn-s" onClick={onToggle}>
          {c.enabled ? '停用' : '启用'}
        </button>
        <Tooltip content="编辑">
          <button className="ds-btn ds-btn-ghost ds-btn-s" onClick={onEdit} aria-label={`编辑 ${c.name}`}>
            <IconEdit size={12} />
          </button>
        </Tooltip>
        <Tooltip content="删除">
          <button
            className="ds-btn ds-btn-ghost ds-btn-s"
            style={{ color: 'var(--color-danger)' }}
            onClick={onRemove}
            aria-label={`删除 ${c.name}`}
          >
            <IconTrash size={12} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

/** 这条渠道现在通不通。刚点过测试就说测试的结果，否则说最近一次发送的结果 */
function ChannelStatus({ channel: c, test }: { channel: NotifyChannel; test: TestState | undefined }) {
  if (test === 'busy') return <span className="text-ds-description">正在发送测试消息…</span>;
  if (test?.ok) {
    return (
      <span style={{ color: 'var(--color-ok)' }}>
        <IconCheck size={11} style={{ verticalAlign: -1, marginRight: 4 }} />
        测试消息已送达，去看看收到没有
      </span>
    );
  }
  const failed = test ? test.error : c.lastError;
  if (failed) {
    return (
      <span style={{ color: 'var(--color-danger)' }}>
        没送到：{failed}
        {!test && c.lastErrorAt > 0 && ` · ${ago(c.lastErrorAt)}`}
        {c.pending > 0 && ` · 还有 ${c.pending} 批告警等着重试`}
      </span>
    );
  }
  return (
    <span className="text-ds-description">
      {c.lastOkAt > 0 ? `上次送达 ${ago(c.lastOkAt)}` : '还没发过'}
    </span>
  );
}

function ChannelDialog({
  channel,
  onClose,
  onSaved,
}: {
  channel: NotifyChannel | null;
  onClose: () => void;
  onSaved: (c: NotifyChannel, isNew: boolean) => void;
}) {
  const isNew = channel === null;
  const [kind, setKind] = useState<NotifyChannel['kind']>(channel?.kind ?? 'telegram');
  const [name, setName] = useState(channel?.name ?? '');
  // 凭据一律从空白开始。编辑时留空 = 不改
  const [token, setToken] = useState('');
  const [chatId, setChatId] = useState(channel?.telegram?.chatId ?? '');
  const [threadId, setThreadId] = useState(channel?.telegram?.threadId ?? '');
  const [apiBase, setApiBase] = useState(channel?.telegram?.apiBase ?? '');
  const [url, setUrl] = useState('');
  const [authorization, setAuthorization] = useState('');
  const [clearAuth, setClearAuth] = useState(false);
  const [template, setTemplate] = useState(channel?.webhook?.template ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    setBusy(true);
    setError('');
    const body: ChannelInput =
      kind === 'telegram'
        ? { name, token, chatId, threadId, apiBase }
        : { name, url, authorization: clearAuth ? null : authorization, template };
    try {
      const saved = isNew
        ? await api.createNotifyChannel({ ...body, kind })
        : await api.updateNotifyChannel(channel.id, body);
      onSaved(saved, isNew);
    } catch (e) {
      setError(message(e, '保存失败'));
      setBusy(false);
    }
  }

  return (
    <Modal
      title={isNew ? '添加推送渠道' : '编辑推送渠道'}
      subtitle={isNew ? '保存后会立刻发一条测试消息' : `${KIND_LABEL[kind]} · 凭据留空就是不改`}
      onClose={onClose}
      width={560}
      footer={
        <>
          <span style={{ flex: 1 }} />
          <button className="ds-btn ds-btn-ghost" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="ds-btn ds-btn-primary" onClick={() => void save()} disabled={busy}>
            {busy ? '保存中…' : isNew ? '保存并测试' : '保存'}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {error && <Alert title="没保存成功">{error}</Alert>}

        {isNew && (
          // 竖排的 flex 会把它拉满整行，两个选项只占左边一小截，看着像没画完
          <div style={{ alignSelf: 'flex-start' }}>
            <Segmented
              value={kind}
              onChange={setKind}
              ariaLabel="渠道类型"
              options={[
                { value: 'telegram', label: 'Telegram' },
                { value: 'webhook', label: 'Webhook' },
              ]}
            />
          </div>
        )}

        <Field label="名称" hint="只用来在面板里区分，不会出现在消息里">
          <TextInput
            value={name}
            maxLength={40}
            placeholder={KIND_LABEL[kind]}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>

        {kind === 'telegram' ? (
          <>
            <Field
              label="Bot Token"
              required={isNew}
              hint="在 Telegram 里找 @BotFather 新建一个机器人，它会给你这串东西"
            >
              <PasswordInput
                value={token}
                placeholder={channel?.telegram ? `已保存（${channel.telegram.tokenHint}），留空不改` : '123456789:AA…'}
                onChange={(e) => setToken(e.target.value)}
              />
            </Field>
            <FieldRow>
              <Field
                label="Chat ID"
                grow
                required
                hint="发给自己：先跟机器人说一句话。发到群里：先把机器人拉进群，群的 ID 以 - 开头"
              >
                <TextInput value={chatId} placeholder="-1001234567890" onChange={(e) => setChatId(e.target.value)} />
              </Field>
              <Field label="话题编号" width={150} hint="群组开了话题才要填">
                <TextInput value={threadId} inputMode="numeric" onChange={(e) => setThreadId(e.target.value)} />
              </Field>
            </FieldRow>
            <Field
              label="API 地址"
              hint="面板所在的机器连不上 api.telegram.org 时，填你自己的反向代理。改动它需要重新填 Token"
            >
              <TextInput
                type="url"
                value={apiBase}
                placeholder="https://api.telegram.org"
                onChange={(e) => setApiBase(e.target.value)}
              />
            </Field>
          </>
        ) : (
          <>
            <Field label="地址" required={isNew} hint="用 POST 发 JSON。飞书、钉钉这类机器人的密钥就在地址里，保存后不再显示">
              <TextInput
                type="url"
                value={url}
                placeholder={channel?.webhook ? `已保存（${channel.webhook.urlHint}），留空不改` : 'https://…'}
                onChange={(e) => setUrl(e.target.value)}
              />
            </Field>
            <Field label="Authorization" hint="对方要求鉴权才填，会原样放进请求头，例如 Bearer xxx">
              <PasswordInput
                value={authorization}
                disabled={clearAuth}
                placeholder={channel?.webhook?.hasAuthorization ? '已保存，留空不改' : ''}
                onChange={(e) => setAuthorization(e.target.value)}
              />
            </Field>
            {channel?.webhook?.hasAuthorization && (
              <button
                className="ds-btn ds-btn-ghost ds-btn-s"
                style={{ alignSelf: 'flex-start', marginTop: -8 }}
                onClick={() => setClearAuth((v) => !v)}
              >
                {clearAuth ? '还是保留原来的' : '清除已保存的 Authorization'}
              </button>
            )}
            <Field
              label="消息格式"
              hint="留空用默认格式，里面有结构化的告警列表。填 JSON 可以改成对方要的样子，{{text}} 和 {{title}} 会换成内容。这里会原样显示，别写密钥"
            >
              <TextArea
                value={template}
                rows={3}
                placeholder='{"content": "{{text}}"}'
                onChange={(e) => setTemplate(e.target.value)}
                style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
              />
            </Field>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: -8 }}>
              {PRESETS.map((p) => (
                <button key={p.label} className="ds-btn ds-btn-ghost ds-btn-s" onClick={() => setTemplate(p.template)}>
                  {p.label}
                </button>
              ))}
              {template && (
                <button className="ds-btn ds-btn-ghost ds-btn-s" onClick={() => setTemplate('')}>
                  用默认格式
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
