// 邮件面板「设置」视图：后台同步间隔、远程图片、模型整理（开关 + 账号类型 / 模型 / 思考等级）。每项改完立即保存（POST /api/mail/settings 返回完整设置）。
// Outlook 一律用 Cosyee 通用应用（client_id 由 remote/mail-oauth.json 下发），界面不提供覆盖；后端的 msClientId/msTenant 字段保留，仅供手工改配置排障。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MAIL_AI_BACKENDS,
  backendForGroup,
  type DelegateAccountGroup,
  type DelegateBackendId,
  type MailAiRoute,
  type MailSettings,
  type SubagentRoute,
} from '@cosyee/shared';
import { useSubagents } from '../../app/useSubagents';
import { api } from '../../core/api';
import { BrandIcon } from '../icons/BrandIcon';
import { SegmentedControl, SettingRow, Switch } from '../kit';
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
  onSave: (patch: Partial<MailSettings>) => Promise<MailSettings>;
}

const SYNC_ITEMS = [
  { value: '0', label: '关闭' },
  { value: '1', label: '1 分钟' },
  { value: '5', label: '5 分钟' },
  { value: '15', label: '15 分钟' },
  { value: '30', label: '30 分钟' },
] as const;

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

export function MailSettingsView({ settings, onSave }: MailSettingsViewProps) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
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

  const accounts = subagents?.accounts ?? [];
  const defaultAccounts = subagents?.defaultAccounts;
  const route = settings.ai.route;
  const subRoute = route ? toSubRoute(route) : null;
  const defaultAccountId = subRoute
    ? resolveGroupDefaultAccountId(subRoute.group, accounts, defaultAccounts)
    : undefined;

  const backend = route?.backend;
  useEffect(() => {
    if (!backend || !defaultAccountId) return;
    if (backend === 'claude') loadClaudeModels(defaultAccountId, false);
    else loadDelegateModels(backend, defaultAccountId, false);
  }, [backend, defaultAccountId, loadClaudeModels, loadDelegateModels]);

  const setRoute = (next: MailAiRoute | null) => {
    void save('route', { ai: { ...settings.ai, route: next } });
  };

  const groupItems: MenuEntry[] = [
    {
      key: 'auto',
      label: '自动（Haiku，省额度）',
      note: '自动选用可用的 Claude / API / Kiro 账号与 Haiku，不开思考',
      checked: route === null,
      onSelect: () => {
        if (route !== null) setRoute(null);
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
        setRoute({ backend: backendForGroup(group), group, model: null, effort: null });
      },
    }),
  ];

  const controls = subRoute
    ? buildRouteControls({
        route: subRoute,
        defaultAccountId,
        onChangeRoute: (next) => setRoute(fromSubRoute(next)),
        claudeModels,
        onLoadClaudeModels: loadClaudeModels,
        delegateModels,
        onLoadDelegateModels: loadDelegateModels,
      })
    : null;

  // 邮件整理不跟随主会话：Claude 的「跟随主会话」项改叫「默认」/「不思考」
  const modelItems = controls?.modelItems.map((m) =>
    'key' in m && m.key === 'cm:follow' ? { ...m, label: '默认', note: '使用该账号的默认模型' } : m,
  ) ?? [];
  const modelLabel = controls ? (route?.model ? controls.modelLabel : '默认') : '';

  // 不选强度时：Claude 关闭思考，其他后端用各自最低的一档（不是后端自己的默认强度）
  const effortItems = controls?.effortItems.map((m) => {
    if (!('key' in m)) return m;
    if (m.key === 'ce:follow') return { ...m, label: '不思考', note: '关闭思考，最快、省额度（默认）' };
    if (m.key === 'default') return { ...m, label: '最低', note: '用该类型最低的思考强度，最快、省额度（默认）' };
    return m;
  }) ?? [];
  const effortLabel = controls ? (route?.effort ? controls.effortText : backend === 'claude' ? '不思考' : '最低') : '';

  const groupLabel = route ? groupMeta(route.group).label : '自动（Haiku，省额度）';
  const groupIcon = route ? <BrandIcon kind={brandOf(route.group)} size={14} /> : undefined;
  const routeDisabled = !settings.ai.enabled || busy === 'route';
  const syncValue = SYNC_ITEMS.some((i) => i.value === String(settings.syncMinutes)) ? String(settings.syncMinutes) : '5';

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
        <div className="cz-sub__field is-full">
          <span className="cz-sub__field-label">账号类型</span>
          <RoutePick
            name="整理账号类型"
            label={groupLabel}
            icon={groupIcon}
            items={groupItems}
            minWidth={240}
            disabled={routeDisabled}
          />
        </div>
        {controls && (
          <div className="cz-sub__fields">
            <div className={`cz-sub__field${controls.showEffort ? '' : ' is-full'}`}>
              <span className="cz-sub__field-label">模型</span>
              <RoutePick
                name="整理模型"
                label={modelLabel}
                items={modelItems}
                onOpen={controls.onOpenModel}
                disabled={routeDisabled}
              />
            </div>
            {controls.showEffort && (
              <div className="cz-sub__field">
                <span className="cz-sub__field-label">思考等级</span>
                <RoutePick
                  name="整理思考等级"
                  label={effortLabel}
                  items={effortItems}
                  onOpen={controls.onOpenEffort}
                  effort
                  disabled={routeDisabled}
                />
              </div>
            )}
          </div>
        )}
        <p className="cz-mail-set__hint">
          额度用完时自动换同类型的其他账号。只处理新到的邮件，每 10 封一批：分类、一句话摘要、提取验证码和金额日期，重要的弹出通知；广告和垃圾邮件归入「已过滤」。
          关闭后仍会用本地规则识别验证码。提示词可在「自我优化」里调整。
        </p>
      </section>

    </div>
  );
}
