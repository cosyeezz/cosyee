import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BrowserProfileStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { Button, Select, TextField } from '../kit';

const DEFAULT_FALLBACK: BrowserProfileStatus = {
  id: 'default',
  name: '默认身份',
  running: false,
  display: 'closed',
  owner: 'ai',
  url: null,
  title: null,
  viewers: 0,
};

export interface BrowserProfilesController {
  profiles: BrowserProfileStatus[];
  loaded: boolean;
  reload: () => void;
  renameProfile: (id: string, name: string) => Promise<void>;
  createProfile: (name: string) => Promise<BrowserProfileStatus>;
  profileLabel: (id?: string | null) => string;
}

export function useBrowserProfiles(enabled = true): BrowserProfilesController {
  const [profiles, setProfiles] = useState<BrowserProfileStatus[]>([DEFAULT_FALLBACK]);
  const [loaded, setLoaded] = useState(false);
  const seq = useRef(0);

  const reload = useCallback(() => {
    if (!enabled) return;
    const cur = ++seq.current;
    api.browserStatus().then(
      (s) => {
        if (cur !== seq.current) return;
        if (s?.profiles?.length) {
          setProfiles(s.profiles);
          setLoaded(true);
        }
      },
      () => {
        /* 预览页或单测无后端时保留默认身份兜底 */
      },
    );
  }, [enabled]);

  useEffect(() => {
    if (!enabled) setLoaded(false);
    reload();
  }, [enabled, reload]);

  const createProfile = useCallback(async (rawName: string): Promise<BrowserProfileStatus> => {
    const trimmed = rawName.trim().slice(0, 32) || '新身份';
    const created = await api.browserCreateProfile(trimmed);
    setProfiles((prev) => (prev.some((p) => p.id === created.id) ? prev : [...prev, created]));
    setLoaded(true);
    return created;
  }, []);

  const renameProfile = useCallback(async (id: string, rawName: string) => {
    const name = rawName.trim();
    if (!name) throw new Error('身份名称不能为空');
    if ([...name].length > 32) throw new Error('名称最长 32 个字');
    const saved = await api.browserRenameProfile(id, name);
    setProfiles(prev => prev.map(p => p.id === id ? saved : p));
    reload();
  }, [reload]);

  const nameMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of profiles) m.set(p.id, p.name);
    if (!m.has('default')) m.set('default', '默认身份');
    return m;
  }, [profiles]);

  const profileLabel = useCallback(
    (id?: string | null): string => {
      const k = id?.trim();
      if (!k) return '未绑定';
      if (!loaded) return k;
      return nameMap.get(k) ?? `${k}（已删除）`;
    },
    [loaded, nameMap],
  );

  return { profiles, loaded, reload, renameProfile, createProfile, profileLabel };
}

const EMPTY_VALUE = '__unbound__';

export interface BrowserProfilePickerProps {
  value: string;
  onChange: (profileId: string) => void;
  profiles: readonly BrowserProfileStatus[];
  onCreateProfile?: (name: string) => Promise<BrowserProfileStatus>;
  /** 允许「不绑定身份」（用于保险箱账号可选绑定） */
  allowEmpty?: boolean;
  emptyLabel?: string;
  /** 点击新建时的建议名称 */
  suggestedName?: string;
  disabled?: boolean;
  ariaLabel?: string;
}

export function BrowserProfilePicker({
  value,
  onChange,
  profiles,
  onCreateProfile,
  allowEmpty = false,
  emptyLabel = '未绑定（跟随当前浏览器身份）',
  suggestedName = '',
  disabled = false,
  ariaLabel = '浏览器身份',
}: BrowserProfilePickerProps) {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const options = useMemo(() => {
    const list: Array<{ value: string; label: string }> = [];
    if (allowEmpty) list.push({ value: EMPTY_VALUE, label: emptyLabel });
    const seen = new Set<string>();
    for (const p of profiles) {
      seen.add(p.id);
      list.push({ value: p.id, label: p.name });
    }
    if (!seen.has('default')) {
      list.unshift(...(allowEmpty ? [] : [{ value: 'default', label: '默认身份' }]));
      if (allowEmpty) list.splice(1, 0, { value: 'default', label: '默认身份' });
    }
    const cur = value.trim();
    if (cur && !seen.has(cur) && cur !== 'default') {
      list.push({ value: cur, label: `${cur}（已删除）` });
    }
    return list;
  }, [allowEmpty, emptyLabel, profiles, value]);

  const selectVal = allowEmpty ? (value.trim() || EMPTY_VALUE) : (value.trim() || 'default');

  const startCreate = () => {
    setErr(null);
    setNewName(suggestedName.slice(0, 32));
    setCreating(true);
  };

  const confirmCreate = async () => {
    if (!onCreateProfile || busy || !newName.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      const p = await onCreateProfile(newName.trim());
      onChange(p.id);
      setCreating(false);
      setNewName('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (creating && onCreateProfile) {
    return (
      <div className="ui-stack">
        <div className="ui-row">
          <TextField
            size="sm"
            aria-label="新浏览器身份名称"
            value={newName}
            maxLength={32}
            placeholder="身份名称，例如：B站-小号"
            disabled={busy}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void confirmCreate();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setCreating(false);
              }
            }}
          />
          <Button type="button" size="sm" variant="neutral" loading={busy} disabled={!newName.trim() || busy} onClick={() => void confirmCreate()}>
            创建并绑定
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setCreating(false)}>
            取消
          </Button>
        </div>
        {err && <span className="ui-text" role="alert">{err}</span>}
      </div>
    );
  }

  return (
    <div className="ui-row">
      <Select
        size="sm"
        aria-label={ariaLabel}
        value={selectVal}
        disabled={disabled}
        options={options}
        onValueChange={(v) => onChange(v === EMPTY_VALUE ? '' : v)}
      />
      {onCreateProfile && (
        <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={startCreate}>
          <Icon name="plus" size={12} />新建身份
        </Button>
      )}
    </div>
  );
}
