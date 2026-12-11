// 邮件面板「设置」视图：后台同步间隔、远程图片、模型整理（开关 + 账号类型 / 模型 / 思考等级）。每项改完立即保存（POST /api/mail/settings 返回完整设置）。
// Outlook 一律用 Cosyee 通用应用（client_id 由 remote/mail-oauth.json 下发），界面不提供覆盖；后端的 msClientId/msTenant 字段保留，仅供手工改配置排障。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MAIL_AI_BACKENDS,
  backendForGroup,
  type DelegateAccountGroup,
  type DelegateBackendId,
  type MailAiRoute,
  type MailDigestDetail,
  type MailDigestFrequency,
  type MailDigestKind,
  type MailSettings,
  type MailSettingsPatch,
  type SubagentRoute,
} from '@cosyee/shared';
import { useSubagents } from '../../app/useSubagents';
import { api } from '../../core/api';
import { BrandIcon } from '../icons/BrandIcon';
import { Button, SegmentedControl, Select, SettingRow, Switch } from '../kit';
import type { MenuEntry } from '../menus/Menu';
import {
  Pick as RoutePick,
  brandOf,
  buildGroupMenuItems,
  buildRouteControls,
  delegateCacheKey,
  groupMeta,
  resolveGroupDefaultAccountId,
  type ClaudeAccountModels,
  type DelegateModelsEntry,
} from '../context/routeControls';

export interface MailSettingsViewProps {
  settings: MailSettings;
  onSave: (patch: MailSettingsPatch) => Promise<MailSettings>;
  onRunDigest?: (kind: MailDigestKind) => Promise<MailDigestDetail>;
  onOpenDigest?: (digestId: string) => void;
}

const SYNC_ITEMS = [
  { value: '0', label: '关闭' },
  { value: '1', label: '1 分钟' },
  { value: '5', label: '5 分钟' },
  { value: '15', label: '15 分钟' },
  { value: '30', label: '30 分钟' },
] as const;

const DIGEST_FREQ_ITEMS = [
  { value: 'off', label: '关闭' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
] as const;

const WEEKDAY_OPTIONS = [
  { value: '0', label: '周一' },
  { value: '1', label: '周二' },
  { value: '2', label: '周三' },
  { value: '3', label: '周四' },
  { value: '4', label: '周五' },
  { value: '5', label: '周六' },
  { value: '6', label: '周日' },
];

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, h) => ({
  value: String(h),
  label: `${String(h).padStart(2, '0')} 时`,
}));

const BASE_MINUTES = [0, 15, 30, 45];
function minuteOptions(current: number) {
  const vals = BASE_MINUTES.includes(current) ? BASE_MINUTES : [...BASE_MINUTES, current].sort((a, b) => a - b);
  return vals.map((m) => ({ value: String(m), label: `${String(m).padStart(2, '0')} 分` }));
}

const noopFlash = () => {};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const toSubRoute = (r: MailAiRoute): SubagentRoute => ({
  backend: r.backend,
  group: r.group,
  model: r.model,
  effort: r.effort,
});

const fromSubRoute = (r: SubagentRoute): MailAiRoute => ({
  backend: r.backend,
  group: r.group,
  model: r.model,
  effort: r.effort,
});

interface RoutePickerProps {
  prefix: string;
  route: MailAiRoute | null;
  disabled: boolean;
  accounts: NonNullable<ReturnType<typeof useSubagents>['subagents']>['accounts'];
  defaultAccounts: NonNullable<ReturnType<typeof useSubagents>['subagents']>['defaultAccounts'];
  claudeModels: Record<string, ClaudeAccountModels>;
  delegateModels: Record<string, DelegateModelsEntry>;
  onLoadClaudeModels: (accountId: string, refresh: boolean) => void;
  onLoadDelegateModels: (backend: DelegateBackendId, accountId: string, refresh: boolean) => void;
  onChange: (next: MailAiRoute | null) => void;
}

function MailRoutePicker({
  prefix,
  route,
  disabled,
  accounts,
  defaultAccounts,
  claudeModels,
  delegateModels,
  onLoadClaudeModels,
  onLoadDelegateModels,
  onChange,
}: RoutePickerProps) {
  const subRoute = route ? toSubRoute(route) : null;
  const defaultAccountId = subRoute
    ? resolveGroupDefaultAccountId(subRoute.group, accounts, defaultAccounts)
    : undefined;
  const backend = route?.backend;

  useEffect(() => {
    if (!backend || !defaultAccountId) return;
    if (backend === 'claude') onLoadClaudeModels(defaultAccountId, false);
    else onLoadDelegateModels(backend, defaultAccountId, false);
  }, [backend, defaultAccountId, onLoadClaudeModels, onLoadDelegateModels]);

  const groupItems: MenuEntry[] = [
    {
      key: 'auto',
      label: '自动（Haiku，省额度）',
      note: '自动选用可用的 Claude / API / Kiro 账号与 Haiku，不开思考',
      checked: route === null,
      onSelect: () => {
        if (route !== null) onChange(null);
      },
    },
    { kind: 'sep', key: 'sep-auto' },
    ...buildGroupMenuItems({
      accounts,
      defaultAccounts,
      currentRoute: subRoute,
      filterGroup: (g) => MAIL_AI_BACKENDS.includes(backendForGroup(g)),
      onSelect: (group: DelegateAccountGroup) => {
        if (route?.group === group) return;
        onChange({ backend: backendForGroup(group), group, model: null, effort: null });
      },
    }),
  ];

  const controls = subRoute
    ? buildRouteControls({
        route: subRoute,
        defaultAccountId,
        onChangeRoute: (next) => onChange(fromSubRoute(next)),
        claudeModels,
        onLoadClaudeModels,
        delegateModels,
        onLoadDelegateModels,
      })
    : null;

  const modelItems = controls?.modelItems.map((m) =>
    'key' in m && m.key === 'cm:follow' ? { ...m, label: '默认', note: '使用该账号的默认模型' } : m,
  ) ?? [];
  const modelLabel = controls ? (route?.model ? controls.modelLabel : '默认') : '';

  const effortItems = controls?.effortItems.map((m) => {
    if (!('key' in m)) return m;
    if (m.key === 'ce:follow') return { ...m, label: '不思考', note: '关闭思考，最快、省额度（默认）' };
    if (m.key === 'default') return { ...m, label: '最低', note: '用该类型最低的思考强度，最快、省额度（默认）' };
    return m;
  }) ?? [];
  const effortLabel = controls ? (route?.effort ? controls.effortText : backend === 'claude' ? '不思考' : '最低') : '';

  const groupLabel = route ? groupMeta(route.group).label : '自动（Haiku，省额度）';
  const groupIcon = route ? <BrandIcon kind={brandOf(route.group)} size={14} /> : undefined;

  return (
    <>
      <div className="cz-sub__field is-full">
        <span className="cz-sub__field-label">账号类型</span>
        <RoutePick
          name={`${prefix}账号类型`}
          label={groupLabel}
          icon={groupIcon}
          items={groupItems}
          minWidth={240}
          disabled={disabled}
        />
      </div>
      {controls && (
        <div className="cz-sub__fields">
          <div className={`cz-sub__field${controls.showEffort ? '' : ' is-full'}`}>
            <span className="cz-sub__field-label">模型</span>
            <RoutePick
              name={`${prefix}模型`}
              label={modelLabel}
              items={modelItems}
              onOpen={controls.onOpenModel}
              disabled={disabled}
            />
          </div>
          {controls.showEffort && (
            <div className="cz-sub__field">
              <span className="cz-sub__field-label">思考等级</span>
              <RoutePick
                name={`${prefix}思考等级`}
                label={effortLabel}
                items={effortItems}
                onOpen={controls.onOpenEffort}
                effort
                disabled={disabled}
              />
            </div>
          )}
        </div>
      )}
    </>
  );
}

export function MailSettingsView({ settings, onSave, onRunDigest, onOpenDigest }: MailSettingsViewProps) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [digestRunning, setDigestRunning] = useState(false);
  const [digestDone, setDigestDone] = useState<MailDigestDetail | null>(null);
  const { subagents } = useSubagents(noopFlash);

  const [claudeModels, setClaudeModels] = useState<Record<string, ClaudeAccountModels>>({});
  const claudeSeqs = useRef(new Map<string, number>());
  const claudeLoaded = useRef(new Set<string>());
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const loadClaudeModels = useCallback((accountId: string, refresh: boolean) => {
    if (!refresh && claudeLoaded.current.has(accountId)) return;
    const seq = (claudeSeqs.current.get(accountId) ?? 0) + 1;
    claudeSeqs.current.set(accountId, seq);
    setClaudeModels((prev) => ({
      ...prev,
      [accountId]: { list: prev[accountId]?.list ?? null, map: prev[accountId]?.map ?? null, loading: true },
    }));
    api.cliModels({ account: accountId, refresh })
      .then((r) => {
        if (!aliveRef.current || claudeSeqs.current.get(accountId) !== seq) return;
        claudeLoaded.current.add(accountId);
        setClaudeModels((prev) => ({
          ...prev,
          [accountId]: { list: r?.models ?? null, map: prev[accountId]?.map ?? null, loading: false },
        }));
      })
      .catch(() => {
        if (!aliveRef.current || claudeSeqs.current.get(accountId) !== seq) return;
        setClaudeModels((prev) => ({
          ...prev,
          [accountId]: { list: prev[accountId]?.list ?? null, map: prev[accountId]?.map ?? null, loading: false },
        }));
      });
  }, []);

  const [delegateModels, setDelegateModels] = useState<Record<string, DelegateModelsEntry>>({});
  const delegateSeqs = useRef(new Map<string, number>());
  const delegateLoaded = useRef(new Set<string>());

  const loadDelegateModels = useCallback((backend: DelegateBackendId, accountId: string, refresh: boolean) => {
    const key = delegateCacheKey(backend, accountId);
    if (!refresh && delegateLoaded.current.has(key)) return;
    const seq = (delegateSeqs.current.get(key) ?? 0) + 1;
    delegateSeqs.current.set(key, seq);
    const isCurrent = () => aliveRef.current && delegateSeqs.current.get(key) === seq;
    setDelegateModels((prev) => ({ ...prev, [key]: { list: prev[key]?.list ?? null, error: null, loading: true } }));
    api.delegateModels({ backend, account: accountId, refresh })
      .then((list) => {
        if (!isCurrent()) return;
        delegateLoaded.current.add(key);
        setDelegateModels((prev) => ({ ...prev, [key]: { list, error: null, loading: false } }));
      })
      .catch((e) => {
        if (!isCurrent()) return;
        setDelegateModels((prev) => ({ ...prev, [key]: { list: prev[key]?.list ?? null, error: errText(e), loading: false } }));
      });
  }, []);

  const save = async (key: string, patch: MailSettingsPatch) => {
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

  const accounts = subagents?.accounts ?? [];
  const defaultAccounts = subagents?.defaultAccounts;
  const syncValue = SYNC_ITEMS.some((i) => i.value === String(settings.syncMinutes)) ? String(settings.syncMinutes) : '5';
  const digest = settings.digest;
  const digestOn = digest.frequency !== 'off';

  const runDigestNow = async () => {
    if (!onRunDigest) return;
    setDigestRunning(true);
    setErr(null);
    setDigestDone(null);
    try {
      const d = await onRunDigest(digest.frequency === 'weekly' ? 'weekly' : 'daily');
      setDigestDone(d);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setDigestRunning(false);
    }
  };

  return (
    <div className="cz-mail-set">
      {err && <div className="cz-mail-banner cz-mail-err" role="alert">操作失败：{err}</div>}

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
            onCheckedChange={(v) => void save('ai', { ai: { enabled: v } })}
          />
        </SettingRow>
        <MailRoutePicker
          prefix="整理"
          route={settings.ai.route}
          disabled={!settings.ai.enabled || busy === 'route'}
          accounts={accounts}
          defaultAccounts={defaultAccounts}
          claudeModels={claudeModels}
          delegateModels={delegateModels}
          onLoadClaudeModels={loadClaudeModels}
          onLoadDelegateModels={loadDelegateModels}
          onChange={(next) => void save('route', { ai: { route: next } })}
        />
        <p className="cz-mail-set__hint">
          额度用完时自动换同类型的其他账号。只处理新到的邮件，每 10 封一批：分类、一句话摘要、提取验证码和金额日期，重要的弹出通知；广告和垃圾邮件归入「已过滤」。
          关闭后仍会用本地规则识别验证码。提示词可在「自我优化」里调整。
        </p>
      </section>

      <section className="cz-mail-set__sec" aria-labelledby="mail-set-digest">
        <h3 id="mail-set-digest" className="cz-mail-set__title">定期整理</h3>
        <SettingRow label="整理频率">
          <SegmentedControl
            size="sm"
            aria-label="定期整理频率"
            items={DIGEST_FREQ_ITEMS}
            value={digest.frequency}
            disabled={busy === 'digest-freq'}
            onChange={(v) => void save('digest-freq', { digest: { frequency: v as MailDigestFrequency } })}
          />
        </SettingRow>
        {digest.frequency === 'weekly' && (
          <SettingRow label="每周时间">
            <Select
              size="sm"
              className="cz-mail-set__sel"
              aria-label="每周整理星期"
              value={String(digest.weekday)}
              options={WEEKDAY_OPTIONS}
              disabled={busy === 'digest-day'}
              onValueChange={(v) => void save('digest-day', { digest: { weekday: Number(v) } })}
            />
          </SettingRow>
        )}
        {digestOn && (
          <SettingRow label="整理时刻（北京时间）">
            <div className="cz-mail-set__time">
              <Select
                size="sm"
                className="cz-mail-set__time-sel"
                aria-label="整理小时"
                value={String(digest.hour)}
                options={HOUR_OPTIONS}
                disabled={busy === 'digest-hour'}
                onValueChange={(v) => void save('digest-hour', { digest: { hour: Number(v) } })}
              />
              <Select
                size="sm"
                className="cz-mail-set__time-sel"
                aria-label="整理分钟"
                value={String(digest.minute)}
                options={minuteOptions(digest.minute)}
                disabled={busy === 'digest-min'}
                onValueChange={(v) => void save('digest-min', { digest: { minute: Number(v) } })}
              />
            </div>
          </SettingRow>
        )}
        <MailRoutePicker
          prefix="定期整理"
          route={digest.route}
          disabled={!digestOn || busy === 'digest-route'}
          accounts={accounts}
          defaultAccounts={defaultAccounts}
          claudeModels={claudeModels}
          delegateModels={delegateModels}
          onLoadClaudeModels={loadClaudeModels}
          onLoadDelegateModels={loadDelegateModels}
          onChange={(next) => void save('digest-route', { digest: { route: next } })}
        />
        {onRunDigest && (
          <div className="cz-mail-set__run">
            <Button
              size="sm"
              variant="neutral"
              loading={digestRunning}
              onClick={() => void runDigestNow()}
            >
              立即整理一次
            </Button>
            {digestDone && (
              <span className="cz-mail-ok">
                已生成「{digestDone.title}」
                {onOpenDigest && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="ui-link"
                      onClick={() => onOpenDigest(digestDone.id)}
                    >
                      查看
                    </button>
                  </>
                )}
              </span>
            )}
          </div>
        )}
        <p className="cz-mail-set__hint">
          按北京时间汇总周期内已整理的邮件，提炼重点与分组，不重读正文；生成后推送通知，可在「整理」页查看。
        </p>
      </section>

    </div>
  );
}
