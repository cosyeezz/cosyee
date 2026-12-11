// 邮件面板「设置」视图：后台同步间隔、远程图片、模型整理（开关 + 模型）、微软 OAuth 自定义应用。
// 每项改完立即保存（POST /api/mail/settings 返回完整设置）；client_id / tenant 失焦时保存。
import { useEffect, useState } from 'react';
import type { MailSettings, TranslateRoute } from '@cosyee/shared';
import { Select, SegmentedControl, SettingRow, Switch, TextField } from '../kit';

export interface MailSettingsViewProps {
  settings: MailSettings;
  onSave: (patch: Partial<MailSettings>) => Promise<MailSettings>;
}

const SYNC_ITEMS = [
  { value: '0', label: '关闭' },
  { value: '1', label: '1 分钟' },
  { value: '5', label: '5 分钟' },
  { value: '15', label: '15 分钟' },
  { value: '30', label: '30 分钟' },
] as const;

/** 模型选项：默认走 Claude Haiku（省额度）；其余为 Claude 账号组下的别名 */
const MODEL_OPTIONS = [
  { value: 'default', label: 'Haiku（默认，省额度）' },
  { value: 'sonnet', label: 'Sonnet（更准，较慢）' },
  { value: 'opus', label: 'Opus（最准，最贵）' },
];

const routeKey = (r: TranslateRoute | null): string => {
  if (!r) return 'default';
  if (r.backend === 'claude' && r.group === 'claude' && (r.model === 'sonnet' || r.model === 'opus')) return r.model;
  return 'custom';
};

const keyRoute = (k: string): TranslateRoute | null =>
  k === 'sonnet' || k === 'opus' ? { backend: 'claude', group: 'claude', model: k } : null;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function MailSettingsView({ settings, onSave }: MailSettingsViewProps) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [clientId, setClientId] = useState(settings.msClientId);
  const [tenant, setTenant] = useState(settings.msTenant);

  useEffect(() => setClientId(settings.msClientId), [settings.msClientId]);
  useEffect(() => setTenant(settings.msTenant), [settings.msTenant]);

  const save = async (key: string, patch: Partial<MailSettings>) => {
    setBusy(key);
    setErr(null);
    try {
      await onSave(patch);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const syncValue = SYNC_ITEMS.some((i) => i.value === String(settings.syncMinutes)) ? String(settings.syncMinutes) : '5';
  const mk = routeKey(settings.ai.route);
  const modelOptions = mk === 'custom'
    ? [...MODEL_OPTIONS, { value: 'custom', label: `自定义：${settings.ai.route?.model ?? '默认'}` }]
    : MODEL_OPTIONS;

  return (
    <div className="cz-mail-set">
      {err && <div className="cz-mail-banner cz-mail-err" role="alert">保存失败：{err}</div>}

      <section className="cz-mail-set__sec" aria-labelledby="mail-set-sync">
        <h3 id="mail-set-sync" className="cz-mail-set__title">同步</h3>
        <SettingRow label="自动拉取">
          <SegmentedControl
            size="sm"
            aria-label="自动拉取间隔"
            items={SYNC_ITEMS}
            value={syncValue}
            disabled={busy === 'sync'}
            onChange={(v) => void save('sync', { syncMinutes: Number(v) })}
          />
        </SettingRow>
        <p className="cz-mail-set__hint">新邮件在后台拉取并缓存到本机，打开邮件面板直接读本地；关闭后只在点「立即同步」时拉取。</p>
        <SettingRow label="自动加载远程图片">
          <Switch
            size="sm"
            aria-label="自动加载远程图片"
            checked={settings.remoteImages}
            disabled={busy === 'remote'}
            onCheckedChange={(v) => void save('remote', { remoteImages: v })}
          />
        </SettingRow>
        <p className="cz-mail-set__hint">关闭后，含远程图片的邮件需要手动点「显示图片」，可避免发件人通过图片得知你已读。</p>
      </section>

      <section className="cz-mail-set__sec" aria-labelledby="mail-set-ai">
        <h3 id="mail-set-ai" className="cz-mail-set__title">模型整理</h3>
        <SettingRow label="整理新邮件">
          <Switch
            size="sm"
            aria-label="用模型整理新邮件"
            checked={settings.ai.enabled}
            disabled={busy === 'ai'}
            onCheckedChange={(v) => void save('ai', { ai: { ...settings.ai, enabled: v } })}
          />
        </SettingRow>
        <SettingRow label="模型">
          <Select
            size="sm"
            aria-label="整理用的模型"
            value={mk}
            options={modelOptions}
            disabled={!settings.ai.enabled || busy === 'model'}
            onValueChange={(v) => {
              if (v === 'custom' || v === mk) return;
              void save('model', { ai: { ...settings.ai, route: keyRoute(v) } });
            }}
          />
        </SettingRow>
        <p className="cz-mail-set__hint">
          只处理新到的邮件，每 10 封一批：分类、一句话摘要、提取验证码和金额日期，重要的弹出通知；广告和垃圾邮件归入「已过滤」。
          关闭后仍会用本地规则识别验证码。提示词可在「自我优化」里调整。
        </p>
      </section>

      <section className="cz-mail-set__sec" aria-labelledby="mail-set-ms">
        <h3 id="mail-set-ms" className="cz-mail-set__title">微软账号（高级）</h3>
        <p className="cz-mail-set__hint">
          个人 Outlook / Hotmail 邮箱无需填写。工作或学校邮箱需要管理员在 Microsoft Entra 登记应用后，填入它的 client_id 和租户。
        </p>
        <SettingRow label="client_id">
          <TextField
            size="sm"
            aria-label="微软应用 client_id"
            placeholder="留空使用 Cosyee 内置应用"
            value={clientId}
            spellCheck={false}
            onChange={(e) => setClientId(e.target.value)}
            onBlur={() => clientId.trim() !== settings.msClientId && void save('ms', { msClientId: clientId.trim() })}
          />
        </SettingRow>
        <SettingRow label="租户">
          <TextField
            size="sm"
            aria-label="微软租户"
            placeholder="consumers"
            value={tenant}
            spellCheck={false}
            onChange={(e) => setTenant(e.target.value)}
            onBlur={() => tenant.trim() !== settings.msTenant && void save('ms', { msTenant: tenant.trim() })}
          />
        </SettingRow>
      </section>
    </div>
  );
}
