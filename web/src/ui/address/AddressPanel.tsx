// 工具箱「测试地址」：按国家 / 地区 / 城市生成真实住宅地址 + 同地域风格虚构姓名 + 可选临时邮箱。
// 数据来源是内置 toolkit 的 address.py（OpenStreetMap Nominatim + mail.tm），生成一次要几秒到十几秒。
// 每个字段都能单独复制，底部可一次复制成套身份；邮箱 token 单独一行，方便去 mail.tm 查验证邮件。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AddressCountry, AddressGenerateInput, AddressRecord } from '@cosyee/shared';
import { api } from '../../core/api';
import { copyText } from '../../core/browser';
import { Icon } from '../icons/Icon';
import { Button, IconButton, SegmentedControl, Select, Switch, TextField } from '../kit';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { useDismiss } from '../sidebar/useDismiss';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import './AddressPanel.css';

export interface AddressClient {
  countries(): Promise<AddressCountry[]>;
  generate(input: AddressGenerateInput): Promise<{ ok: true; items: AddressRecord[] }>;
}

const defaultClient: AddressClient = {
  countries: () => api.addressCountries(),
  generate: (input) => api.addressGenerate(input),
};

export interface AddressPanelProps {
  open: boolean;
  onClose: () => void;
  client?: AddressClient;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 国家下拉展示「中文名（English）」，没有中文别名时只显示英文名 */
const countryLabel = (c: AddressCountry): string => {
  const zh = c.aliases.find((a) => /[一-鿿]/.test(a));
  return zh && zh !== c.name ? `${zh}（${c.name}）` : c.name;
};

interface Row {
  key: keyof AddressRecord['fields'] | 'token';
  label: string;
  value: string;
  mono?: boolean;
  muted?: boolean;
}

function rowsOf(rec: AddressRecord): Row[] {
  const f = rec.fields;
  // 姓名本地写法与拉丁拼写不同时合并展示（如「吴伟 / Wei Wu」）
  const name = f.nameLatin && f.nameLatin !== f.name ? `${f.name} / ${f.nameLatin}` : f.name;
  const noDoor = rec.warnings.some((w) => w.includes('无门牌'));
  const rows: Row[] = [
    { key: 'name', label: '姓名', value: name },
    { key: 'address', label: '地址', value: f.address, muted: true },
    { key: 'street', label: '街道', value: f.street },
    { key: 'county', label: '区县', value: f.county },
    { key: 'city', label: '城市', value: f.city },
    { key: 'state', label: '州', value: f.state },
    { key: 'stateFull', label: '州全称', value: f.stateFull },
    { key: 'postcode', label: '邮编', value: f.postcode },
    { key: 'phone', label: '电话号码', value: f.phone, mono: true },
  ];
  if ('email' in f) rows.push({ key: 'email', label: '临时邮箱', value: f.email || '（创建失败）', mono: true, muted: !f.email });
  if (rec.mailbox?.token) rows.push({ key: 'token', label: '邮箱令牌', value: rec.mailbox.token, mono: true, muted: true });
  if (noDoor) rows.push({ key: 'street', label: '缺门牌', value: '该地区 OSM 只有路名，不适合测「门牌不存在」', muted: true });
  return rows;
}

/** 成套复制：姓名 / 街道 / 城市 / 州 / 邮编 / 电话 / 邮箱 一行一个，直接贴进表单或文档 */
function plainText(rec: AddressRecord): string {
  const f = rec.fields;
  const lines = [
    `姓名 ${f.nameLatin && f.nameLatin !== f.name ? `${f.name} / ${f.nameLatin}` : f.name}`,
    `地址 ${f.address}`,
    `街道 ${f.street}`,
    `区县 ${f.county}`,
    `城市 ${f.city}`,
    `州 ${f.state}（${f.stateFull}）`,
    `邮编 ${f.postcode}`,
    `电话 ${f.phone}`,
  ];
  if ('email' in f && f.email) lines.push(`邮箱 ${f.email}`);
  return lines.join('\n');
}

export default function AddressPanel({ open, onClose, client = defaultClient }: AddressPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(open, panelRef, 140);

  const [countries, setCountries] = useState<AddressCountry[]>([]);
  const [country, setCountry] = useState('');
  const [region, setRegion] = useState('');
  const [city, setCity] = useState('');
  const [count, setCount] = useState<'1' | '2' | '3'>('1');
  const [phone, setPhone] = useState(true);
  const [email, setEmail] = useState(true);
  const [gender, setGender] = useState<'' | 'male' | 'female'>('');
  const [name, setName] = useState('');

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ msg: string; hint?: string } | null>(null);
  const [items, setItems] = useState<AddressRecord[] | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);
  const seq = useRef(0);

  useFocusTrap(panelRef, open && !leaving);
  useDismiss(open && !leaving, panelRef, onClose);

  // 打开时拉国家表（失败只提示，不阻塞表单：也能直接手输国家名）
  useEffect(() => {
    if (!open) return;
    let active = true;
    client.countries()
      .then((list) => {
        if (!active) return;
        setCountries(list);
        setCountry((cur) => cur || list.find((c) => c.iso2 === 'us')?.name || list[0]?.name || '');
      })
      .catch((e) => {
        if (active) setErr({ msg: `读取国家表失败：${errText(e)}`, hint: '可以直接在下方输入国家名（中英文均可）。' });
      });
    return () => { active = false; };
  }, [open, client]);

  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
  }, []);

  const flash = (key: string) => {
    setCopied(key);
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(null), 1400);
  };

  const copy = useCallback(async (key: string, text: string) => {
    const ok = await copyText(text);
    if (ok) flash(key);
  }, []);

  const generate = useCallback(async () => {
    if (busy) return;
    const input: AddressGenerateInput = {
      country: country.trim(),
      count: Number(count),
      phone,
      email,
      ...(region.trim() ? { region: region.trim() } : {}),
      ...(city.trim() ? { city: city.trim() } : {}),
      ...(gender ? { gender } : {}),
      ...(name.trim() ? { name: name.trim() } : {}),
    };
    if (!input.country) {
      setErr({ msg: '请先选国家' });
      return;
    }
    const id = ++seq.current;
    setBusy(true);
    setErr(null);
    try {
      const r = await client.generate(input);
      if (id !== seq.current) return;
      setItems(r.items);
    } catch (e) {
      if (id !== seq.current) return;
      const hint = (e as { hint?: string } | null)?.hint;
      setErr({ msg: errText(e), ...(hint ? { hint } : {}) });
    } finally {
      if (id === seq.current) setBusy(false);
    }
  }, [busy, client, country, region, city, count, phone, email, gender, name]);

  if (!mounted) return null;

  const countryOptions = countries.map((c) => ({ value: c.name, label: countryLabel(c) }));

  return createPortal(
    <div className={`cz-addr-scrim${leaving ? ' is-leaving' : ''}`}>
      <div
        ref={panelRef}
        className={`cz-addr${leaving ? ' is-leaving' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="测试地址"
        {...inertLeaving(leaving)}
      >
        <header className="cz-addr-head">
          <span className="cz-addr-head__ic"><Icon name="address" size={17} /></span>
          <div className="cz-addr-head__info">
            <div className="cz-addr-head__title">测试地址</div>
            <div className="cz-addr-head__sub">
              真实住宅地址 + 同地域风格姓名 + 临时邮箱，用于地址校验测试
            </div>
          </div>
          <IconButton onClick={onClose} title="关闭" aria-label="关闭测试地址"><Icon name="close" size={16} /></IconButton>
        </header>

        <div className="cz-addr-body">
          <form
            className="cz-addr-form"
            onSubmit={(e) => { e.preventDefault(); void generate(); }}
          >
            <div className="cz-addr-field">
              <label className="cz-addr-label" htmlFor="cz-addr-country">国家</label>
              {countryOptions.length > 0 ? (
                <Select
                  id="cz-addr-country"
                  value={countryOptions.some((o) => o.value === country) ? country : ''}
                  onValueChange={setCountry}
                  options={countryOptions}
                  placeholder="选择国家"
                  disabled={busy}
                  aria-label="国家"
                />
              ) : (
                <TextField
                  id="cz-addr-country"
                  value={country}
                  onChange={(e) => setCountry(e.target.value)}
                  placeholder="如 美国 / United States / US"
                  disabled={busy}
                />
              )}
            </div>

            <div className="cz-addr-field">
              <label className="cz-addr-label" htmlFor="cz-addr-region">地区</label>
              <TextField
                id="cz-addr-region"
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                placeholder="州 / 省 / 都道府县，如 Texas"
                disabled={busy}
              />
            </div>

            <div className="cz-addr-field">
              <label className="cz-addr-label" htmlFor="cz-addr-city">城市</label>
              <TextField
                id="cz-addr-city"
                value={city}
                onChange={(e) => setCity(e.target.value)}
                placeholder="如 Austin"
                disabled={busy}
              />
            </div>

            <div className="cz-addr-field">
              <span className="cz-addr-label">条数</span>
              <SegmentedControl
                size="sm"
                value={count}
                onChange={(v) => setCount(v as '1' | '2' | '3')}
                disabled={busy}
                aria-label="生成条数"
                items={[
                  { value: '1', label: '1' },
                  { value: '2', label: '2' },
                  { value: '3', label: '3' },
                ]}
              />
            </div>

            <div className="cz-addr-field">
              <span className="cz-addr-label">姓名性别</span>
              <SegmentedControl
                size="sm"
                value={gender}
                onChange={(v) => setGender(v as '' | 'male' | 'female')}
                disabled={busy}
                aria-label="姓名性别"
                items={[
                  { value: '', label: '随机' },
                  { value: 'male', label: '男' },
                  { value: 'female', label: '女' },
                ]}
              />
            </div>

            <div className="cz-addr-field cz-addr-field--wide">
              <label className="cz-addr-label" htmlFor="cz-addr-name">指定姓名</label>
              <TextField
                id="cz-addr-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="留空则按国家随机生成"
                disabled={busy}
              />
            </div>

            <div className="cz-addr-toggles">
              <label className="cz-addr-toggle">
                <Switch checked={phone} onCheckedChange={setPhone} size="sm" disabled={busy} aria-label="生成电话" />
                电话（个人号占位）
              </label>
              <label className="cz-addr-toggle">
                <Switch checked={email} onCheckedChange={setEmail} size="sm" disabled={busy} aria-label="创建临时邮箱" />
                临时邮箱
              </label>
            </div>

            <div className="cz-addr-actions">
              <Button type="submit" variant="primary" loading={busy} disabled={busy || !country.trim()}>
                {busy ? '生成中…' : items ? '再生成一条' : '生成'}
              </Button>
              {items && !busy && (
                <Button type="button" variant="ghost" onClick={() => void generate()}>换一条</Button>
              )}
            </div>
          </form>

          <div className="cz-addr-result" aria-live="polite" aria-busy={busy}>
            {err && (
              <div className="cz-addr-err" role="alert">
                <div className="cz-addr-err__msg">{err.msg}</div>
                {err.hint && <div className="cz-addr-hint">{err.hint}</div>}
              </div>
            )}

            {busy && !items && (
              <div className="cz-addr-empty">
                <span className="cz-addr-empty__ic"><Icon name="address" size={22} /></span>
                <div>正在 OpenStreetMap 找住宅地址，通常 5–15 秒</div>
                <div className="cz-addr-hint">公共实例限速 1 次/秒，连续生成会排队</div>
              </div>
            )}

            {!busy && !items && !err && (
              <div className="cz-addr-empty">
                <span className="cz-addr-empty__ic"><Icon name="address" size={22} /></span>
                <div>选好国家和城市后点「生成」</div>
                <div className="cz-addr-hint">姓名按当地常见习惯生成；电话号码是个人号格式的占位号</div>
              </div>
            )}

            {items?.map((rec, i) => (
              <section className="cz-addr-card" key={`${i}-${rec.source}`} aria-label={`地址 ${i + 1}`}>
                <div className="cz-addr-card__head">
                  <span className="cz-addr-card__n">{items.length > 1 ? `${i + 1}/${items.length}` : '结果'}</span>
                  <a className="cz-addr-src" href={rec.source} target="_blank" rel="noreferrer">OSM 来源</a>
                  <Button size="sm" variant="neutral" onClick={() => void copy(`all-${i}`, plainText(rec))}>
                    {copied === `all-${i}` ? '已复制' : '复制全部'}
                  </Button>
                </div>
                <dl className="cz-addr-rows">
                  {rowsOf(rec).map((r, j) => (
                    <div className={`cz-addr-row${r.muted ? ' is-muted' : ''}`} key={`${r.key}-${j}`}>
                      <dt className="cz-addr-row__k">{r.label}</dt>
                      <dd className={`cz-addr-row__v${r.mono ? ' is-mono' : ''}`}>{r.value || '—'}</dd>
                      {r.value && (
                        <IconButton
                          className="cz-addr-row__cp"
                          title={`复制${r.label}`}
                          aria-label={`复制${r.label}`}
                          onClick={() => void copy(`${i}-${j}`, r.value)}
                        >
                          <Icon name={copied === `${i}-${j}` ? 'check' : 'copy'} size={13} />
                        </IconButton>
                      )}
                    </div>
                  ))}
                </dl>
                {rec.warnings.length > 0 && (
                  <div className="cz-addr-warn">
                    {rec.warnings.map((w) => <div key={w}>· {w}</div>)}
                  </div>
                )}
              </section>
            ))}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
