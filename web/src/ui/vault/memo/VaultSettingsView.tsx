// 保险箱设置：整理模型、搜索模型（照邮件的开关 + 路由）、主密码、同步入口
import { useEffect, useState } from 'react';
import { Button, SettingRow, Switch, TextField } from '../../kit';
import { Icon } from '../../icons/Icon';
import { ModelRoutePicker } from '../../context/ModelRoutePicker';
import { useRouteModelSources } from '../../context/useRouteModelSources';
import type { VaultMemoClient } from '../../../core/vault/memoClient';
import type { VaultSettings, VaultSettingsPatch } from '../../../core/vault/memoTypes';
import { TabsExtensionSection, type TabsWebClient } from './TabsExtensionSection';

export interface VaultSettingsViewProps {
  client: VaultMemoClient;
  settings: VaultSettings | null;
  onSettings: (s: VaultSettings) => void;
  onBack: () => void;
  onOpenSync?: () => void;
  onToast: (msg: string) => void;
  /** Chrome 扩展区块的接口；预览页传 mock，缺省走 /api/tabs */
  tabsClient?: TabsWebClient;
}

type AiKind = 'organize' | 'search';

const AI_COPY: Record<AiKind, { title: string; label: string; prefix: string; hint: string }> = {
  organize: {
    title: '整理模型',
    label: '用模型整理手动录入',
    prefix: '整理',
    hint: '新建时把原文整理成标题、标签和字段。密码类内容先在本机换成占位符再发给模型；拍照整理固定用 Pi。图片整理选自动时使用默认 Pi 账号的默认模型，请确认模型支持图片。',
  },
  search: {
    title: '搜索模型',
    label: '用模型理解搜索意图',
    prefix: '搜索',
    hint: '开启「AI 搜索」后，只把候选条目的标题、标签和正文摘要发给模型排序；🔒 内容不会发送。失败时退回本地搜索。',
  },
};

export function VaultSettingsView({ client, settings, onSettings, onBack, onOpenSync, onToast, tabsClient }: VaultSettingsViewProps) {
  const sources = useRouteModelSources();
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<{ masterSet: boolean; unlocked: boolean } | null>(null);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [masterErr, setMasterErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    client.unlockStatus().then(
      (s) => alive && setStatus(s),
      () => alive && setStatus(null),
    );
    return () => {
      alive = false;
    };
  }, [client]);

  const save = async (key: string, patch: VaultSettingsPatch) => {
    setBusy(key);
    try {
      onSettings(await client.saveSettings(patch));
    } catch (e) {
      onToast(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const setMaster = async () => {
    if (next.length < 6) return setMasterErr('主密码至少 6 位');
    if (next !== confirm) return setMasterErr('两次输入不一致');
    setBusy('master');
    setMasterErr(null);
    try {
      await client.setMaster({ password: next, current: status?.masterSet ? current : undefined });
      setStatus({ masterSet: true, unlocked: false });
      setCurrent('');
      setNext('');
      setConfirm('');
      onToast(status?.masterSet ? '主密码已修改' : '主密码已设置');
    } catch (e) {
      setMasterErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="cz-vault-main__scroll cz-vault-settings">
      <div className="cz-vault-detail__head">
        <h2 className="cz-vault-detail__title">设置</h2>
        <Button variant="ghost" size="sm" onClick={onBack}>
          完成
        </Button>
      </div>

      {settings &&
        (Object.keys(AI_COPY) as AiKind[]).map((kind) => {
          const cfg = settings.ai[kind];
          const copy = AI_COPY[kind];
          return (
            <section key={kind} className="cz-vault-settings__group" aria-labelledby={`vault-set-${kind}`}>
              <h3 id={`vault-set-${kind}`} className="cz-vault-settings__group-title">
                {copy.title}
              </h3>
              <SettingRow label={copy.label}>
                <Switch
                  size="sm"
                  aria-label={copy.label}
                  checked={cfg.enabled}
                  disabled={busy === `${kind}-on`}
                  onCheckedChange={(v) => void save(`${kind}-on`, { ai: { [kind]: { enabled: v } } })}
                />
              </SettingRow>
              <ModelRoutePicker
                prefix={copy.prefix}
                route={cfg.route}
                disabled={!cfg.enabled || busy === `${kind}-route`}
                {...sources}
                onChange={(route) => void save(`${kind}-route`, { ai: { [kind]: { route } } })}
              />
              {kind === 'organize' && (
                <ModelRoutePicker
                  prefix="图片整理"
                  route={cfg.imageRoute ?? null}
                  disabled={!cfg.enabled || busy === 'organize-image-route'}
                  {...sources}
                  filterBackend={(backend) => backend === 'pi'}
                  autoLabel="自动（Pi 默认账号）"
                  onChange={(route) => void save('organize-image-route', { ai: { organize: { imageRoute: route } } })}
                />
              )}
              <p className="cz-vault-settings__desc">{copy.hint}</p>
            </section>
          );
        })}

      <section className="cz-vault-settings__group" aria-labelledby="vault-set-master">
        <h3 id="vault-set-master" className="cz-vault-settings__group-title">
          主密码
        </h3>
        <p className="cz-vault-settings__desc">
          {status?.masterSet
            ? '已设置。查看、复制或修改 🔒 内容前需要输入主密码，解锁 15 分钟有效。忘记时可用同步恢复码重置。'
            : '未设置。设置后，查看、复制或修改 🔒 内容（含验证码种子）都要先输入主密码，模型无法绕过界面直接读取。'}
        </p>
        <form
          className="cz-vault-form"
          onSubmit={(e) => {
            e.preventDefault();
            void setMaster();
          }}
        >
          {status?.masterSet && (
            <div className="cz-vault-form__row">
              <label className="cz-vault-form__label" htmlFor="vault-master-cur">当前密码</label>
              <TextField
                id="vault-master-cur"
                size="sm"
                type="password"
                autoComplete="current-password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
              />
            </div>
          )}
          <div className="cz-vault-form__row">
            <label className="cz-vault-form__label" htmlFor="vault-master-new">新密码</label>
            <TextField
              id="vault-master-new"
              size="sm"
              type="password"
              autoComplete="new-password"
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
          </div>
          <div className="cz-vault-form__row">
            <label className="cz-vault-form__label" htmlFor="vault-master-confirm">再输一次</label>
            <TextField
              id="vault-master-confirm"
              size="sm"
              type="password"
              autoComplete="new-password"
              value={confirm}
              invalid={!!confirm && confirm !== next}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </div>
          {masterErr && (
            <p className="cz-vault-compose__error" role="alert">
              {masterErr}
            </p>
          )}
          <div className="cz-vault-form__row">
            <span />
            <div className="cz-vault-form__inline">
              <Button type="submit" variant="neutral" size="sm" disabled={!next || busy === 'master'}>
                {status?.masterSet ? '修改主密码' : '设置主密码'}
              </Button>
              {status?.masterSet && status.unlocked && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    void client.lock().then(() => {
                      setStatus({ masterSet: true, unlocked: false });
                      onToast('已锁定');
                    })
                  }
                >
                  <Icon name="lock" size={12} />
                  立即锁定
                </Button>
              )}
            </div>
          </div>
        </form>
      </section>

      <TabsExtensionSection client={tabsClient} onToast={onToast} />

      {onOpenSync && (
        <section className="cz-vault-settings__group" aria-labelledby="vault-set-sync">
          <h3 id="vault-set-sync" className="cz-vault-settings__group-title">
            同步
          </h3>
          <SettingRow label="GitHub 私有仓库加密同步与换机恢复">
            <Button variant="neutral" size="sm" onClick={onOpenSync}>
              打开同步设置
            </Button>
          </SettingRow>
        </section>
      )}
    </div>
  );
}
