// Skill 优化五阶段运行配置弹框：复用 HandoffDialog 的 HandoffGroup（账号 + 模型 + 思考强度）。
// 仅列出 Claude 订阅 / API / Kiro 账号（GET /api/accounts），支持「跟随默认」清除配置。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  hasModelMapping,
  type AccountEntry,
  type CliModelList,
  type SessionConfig,
  type SkillOptRunConfig,
  type UsageInfo,
} from '@cosyee/shared';
import { api } from '../../../core/api';
import { Icon } from '../../icons/Icon';
import { Button } from '../../kit';
import { useMorph } from '../../motion/morph';
import { claudeUsable, entryTitle } from '../../sidebar/accountParts';
import { useFocusTrap } from '../../sidebar/useFocusTrap';
import {
  HandoffGroup,
  resolveGroup,
  type HandoffAccountOption,
  type HandoffGroupState,
} from '../../header/HandoffDialog';
import { useLiveQuota, type AccountModelSource } from '../../header/SwitchAccountDialog';
import '../../header/HandoffDialog.css';

const FALLBACK_DEFAULTS: SessionConfig = { model: 'sonnet', effort: 'medium' };

export interface RunConfigDialogProps {
  current: SkillOptRunConfig | null;
  invalidReason?: string | null;
  onSave: (config: SkillOptRunConfig | null) => Promise<void>;
  onClose: () => void;
}

export function RunConfigDialog({ current, invalidReason, onSave, onClose }: RunConfigDialogProps) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  useFocusTrap(panelRef);
  const close = useCallback(() => requestClose(onClose), [requestClose, onClose]);

  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const [entries, setEntries] = useState<AccountEntry[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [quota, setQuota] = useState<Record<string, UsageInfo | null> | null>(null);
  const [cliLists, setCliLists] = useState<Record<string, { list: CliModelList['models'] | null; loading: boolean }>>({});
  const fetchedModels = useRef(new Set<string>());

  const refreshQuota = useCallback(() => {
    api.accountsQuota({ refresh: true })
      .then((q) => { if (alive.current && q) setQuota(q); })
      .catch(() => {});
  }, []);
  const now = useLiveQuota(refreshQuota);

  useEffect(() => {
    api.accounts().then(
      (r) => {
        if (!alive.current) return;
        setEntries(r && Array.isArray(r.list) ? r.list : []);
        setLoadErr(null);
      },
      (e) => {
        if (!alive.current) return;
        setEntries([]);
        setLoadErr(e instanceof Error ? e.message : String(e));
      },
    );
  }, []);

  // 只列未停用的 Claude 订阅 / API / Kiro 账号（/api/accounts 本身只含这三类）
  const selectable = useMemo(() => (entries ?? []).filter((a) => !a.disabled), [entries]);

  const accountOptions = useMemo<HandoffAccountOption[]>(() => {
    return selectable.map((a) => {
      const usable = claudeUsable(a, now);
      return {
        id: a.id,
        label: entryTitle(a),
        quota: quota ? quota[a.id] ?? null : undefined,
        disabled: !usable,
        note: usable ? undefined : a.loggedIn ? '登录已过期' : '未登录',
      };
    });
  }, [selectable, quota, now]);

  const models = useMemo<Record<string, AccountModelSource>>(() => {
    const out: Record<string, AccountModelSource> = {};
    for (const a of selectable) {
      const m = a.api?.models ?? a.kiro?.models;
      const map = hasModelMapping(m) ? m! : null;
      const rec = cliLists[a.id];
      out[a.id] = {
        list: rec?.list ?? null,
        map,
        loading: !!rec?.loading,
      };
    }
    return out;
  }, [selectable, cliLists]);

  const loadModels = useCallback((accountId: string) => {
    if (!accountId || fetchedModels.current.has(accountId)) return;
    fetchedModels.current.add(accountId);
    setCliLists((prev) => ({ ...prev, [accountId]: { list: prev[accountId]?.list ?? null, loading: true } }));
    api.cliModels({ account: accountId }).then(
      (r) => {
        if (!alive.current) return;
        setCliLists((prev) => ({ ...prev, [accountId]: { list: r?.models ?? null, loading: false } }));
      },
      () => {
        if (!alive.current) return;
        setCliLists((prev) => ({ ...prev, [accountId]: { list: prev[accountId]?.list ?? null, loading: false } }));
      },
    );
  }, []);

  const [value, setValue] = useState<HandoffGroupState | null>(null);
  const initialized = useRef(false);
  useEffect(() => {
    if (initialized.current || entries === null) return;
    initialized.current = true;
    const usable = (id: string) => accountOptions.some((a) => a.id === id && !a.disabled);
    if (current && usable(current.account)) {
      setValue({ account: current.account, model: current.model, effort: current.effort });
      return;
    }
    const active = selectable.find((a) => a.active && usable(a.id))?.id;
    const first = accountOptions.find((a) => !a.disabled)?.id ?? accountOptions[0]?.id ?? '';
    const pick = active ?? first;
    if (pick) setValue({ account: pick });
  }, [entries, accountOptions, selectable, current]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy && !e.defaultPrevented) {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, close]);

  const selectedOpt = value ? accountOptions.find((a) => a.id === value.account) : null;
  const canSave = !busy && !!value && !!selectedOpt && !selectedOpt.disabled;

  const confirm = async () => {
    if (!canSave || !value) return;
    setBusy(true);
    setError(null);
    try {
      const eff = resolveGroup(value, models, undefined, FALLBACK_DEFAULTS);
      await onSave(eff);
      requestClose(onClose);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const clear = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(null);
      requestClose(onClose);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return createPortal(
    <div
      ref={scrimRef}
      className="cz-acct-dlg__scrim cz-modal-scrim so-runcfg-scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) close();
      }}
    >
      <div
        ref={panelRef}
        className="cz-acct-dlg cz-handoff cz-modal so-runcfg-dlg"
        role="dialog"
        aria-modal="true"
        aria-labelledby="so-runcfg-title"
      >
        <div className="cz-handoff__head">
          <div id="so-runcfg-title" className="cz-acct-dlg__title">Skill 优化运行配置</div>
          <p className="cz-handoff__desc">五阶段会话、效果评估的子代理、触发评估都用这组账号和模型</p>
        </div>

        {invalidReason && (
          <p className="cz-handoff__warn" role="alert">
            <Icon name="alert" size={14} />
            <span>当前已保存的配置不可用：{invalidReason}</span>
          </p>
        )}

        {entries === null ? (
          <p className="cz-handoff__desc">读取账号列表中…</p>
        ) : accountOptions.length === 0 ? (
          <p className="cz-acct-dlg__text cz-acct-dlg__text--error">
            {loadErr ? `读取账号列表失败：${loadErr}` : '没有可用的 Claude 订阅 / API / Kiro 账号'}
          </p>
        ) : (
          value && (
            <HandoffGroup
              id="so-runcfg"
              value={value}
              accounts={accountOptions}
              models={models}
              memory={undefined}
              defaults={FALLBACK_DEFAULTS}
              disabled={busy}
              now={now}
              onChange={setValue}
              onNeedModels={loadModels}
            />
          )
        )}

        {error && <p className="cz-acct-dlg__text cz-acct-dlg__text--error">{error}</p>}

        <div className="cz-acct-dlg__btns so-runcfg-dlg__btns">
          <Button variant="ghost" className="so-runcfg-dlg__reset" onClick={() => void clear()} disabled={busy}>
            跟随默认
          </Button>
          <Button variant="ghost" onClick={close} disabled={busy}>取消</Button>
          <Button variant="primary" onClick={() => void confirm()} disabled={!canSave} loading={busy}>保存</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
