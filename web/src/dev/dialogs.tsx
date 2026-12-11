// 弹窗统一（B1）预览稿：http://127.0.0.1:5273/?dev=dialogs&theme=dark|light&open=add|api|login|failed|info|bulk|remove|pop
// 组件先写在本页（dlg-*），用户认可后再迁进 kit 与各弹窗；不接后端。
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import '../styles/tokens.css';
import '../styles/motion.css';
import { Button, IconButton, Popover, PopoverContent, PopoverTrigger, SegmentedControl, TextField } from '../ui/kit';
import { Icon } from '../ui/icons/Icon';
import { useMorph } from '../ui/motion/morph';
import { useDismiss } from '../ui/sidebar/useDismiss';
import { useFocusTrap } from '../ui/sidebar/useFocusTrap';
import './dialogs.css';

const params = new URLSearchParams(location.search);

/* ───── 共用弹窗 ───── */

interface Guard {
  /** 为什么要拦，例如「已填的内容还没保存」 */
  text: string;
  keep: string;
  discard: string;
}

interface DialogProps {
  title: string;
  size?: 'sm' | 'md' | 'lg';
  /** outside = 点外面就关（只读）；form = 点外面不关，只认 ✕ / Esc / 取消 */
  dismiss: 'outside' | 'form';
  /** 有值时，关闭前先在底栏问一次 */
  guard?: Guard | null;
  alert?: boolean;
  /** false = 同一个弹窗换了步骤，不重播入场 */
  enter?: boolean;
  onClose: () => void;
  children: ReactNode;
  footer?: (close: () => void) => ReactNode;
}

function Dialog({ title, size = 'md', dismiss, guard, alert = false, enter = true, onClose, children, footer }: DialogProps) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLElement | null>(null);
  const [asking, setAsking] = useState(false);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true, enter });
  useFocusTrap(panelRef);

  const leave = () => requestClose(onClose);
  const keep = () => {
    setAsking(false);
    backRef.current?.focus({ preventScroll: true });
  };
  const close = () => {
    if (!guard) return leave();
    // 已经在问了：再按一次 Esc = 回去接着填，不会误丢内容
    if (asking) return keep();
    backRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setAsking(true);
  };
  // form：把遮罩也算作「里面」，点外面不触发；outside：只有面板算里面
  useDismiss(true, dismiss === 'form' ? scrimRef : panelRef, close);

  useEffect(() => {
    if (asking) keepRef.current?.focus({ preventScroll: true });
  }, [asking]);
  useEffect(() => {
    if (!guard) setAsking(false);
  }, [guard]);
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel || panel.contains(document.activeElement)) return;
    (panel.querySelector<HTMLElement>('[data-autofocus]') ?? panel).focus({ preventScroll: true });
  }, []);

  const foot = footer?.(close);
  return createPortal(
    <div ref={scrimRef} className="dlg-scrim cz-modal-scrim">
      <div
        ref={panelRef}
        className={`dlg dlg--${size} cz-modal`}
        role={alert ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        <header className="dlg__head">
          <h2 className="dlg__title">{title}</h2>
          <IconButton className="dlg__x" aria-label="关闭" title="关闭（Esc）" onClick={close}>
            <Icon name="close" size={14} />
          </IconButton>
        </header>
        <div className="dlg__body">{children}</div>
        {asking && guard ? (
          <footer className="dlg__foot dlg__foot--ask" role="alert">
            <span className="dlg__ask">{guard.text}</span>
            <Button variant="danger" onClick={leave}>{guard.discard}</Button>
            <Button ref={keepRef} onClick={keep}>{guard.keep}</Button>
          </footer>
        ) : (
          foot && <footer className="dlg__foot">{foot}</footer>
        )}
      </div>
    </div>,
    document.body,
  );
}

/* ───── 表单小件 ───── */

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="dlg-field">
      <span className="dlg-field__label">{label}</span>
      {children}
      {hint && <span className="dlg-field__hint">{hint}</span>}
    </label>
  );
}

interface Method { value: string; label: string; desc: string }

/** 登录方式：无框紧凑列表，只有选中的一项有底色 */
function MethodList({ items, value, onChange }: { items: Method[]; value: string; onChange: (v: string) => void }) {
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const dir = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const next = items[(items.findIndex((m) => m.value === value) + dir + items.length) % items.length]!;
    e.currentTarget.parentElement?.querySelector<HTMLElement>(`[data-method="${next.value}"]`)?.focus();
    onChange(next.value);
  };
  return (
    <div className="dlg-methods" role="radiogroup" aria-label="登录方式">
      {items.map((m) => {
        const on = m.value === value;
        return (
          <button
            key={m.value}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            data-method={m.value}
            className={`dlg-method${on ? ' is-on' : ''}`}
            onClick={() => onChange(m.value)}
            onKeyDown={onKeyDown}
          >
            <span className="dlg-method__label">{m.label}</span>
            <span className="dlg-method__desc">{m.desc}</span>
            <span className="dlg-method__check">{on && <Icon name="check" size={14} />}</span>
          </button>
        );
      })}
    </div>
  );
}

const TARGETS = [
  { value: 'claude', label: 'Claude' },
  { value: 'agy', label: 'Antigravity' },
  { value: 'codex', label: 'Codex' },
  { value: 'codebuddy', label: 'CodeBuddy' },
  { value: 'dsh', label: 'DeepSeek' },
  { value: 'pi', label: 'Pi' },
] as const;
type Target = (typeof TARGETS)[number]['value'];

const KEY: Method = { value: 'key', label: 'API Key', desc: '按量计费，没有订阅额度' };
const METHODS: Record<Target, Method[]> = {
  claude: [
    { value: 'web', label: 'Claude 账号', desc: '打开浏览器登录' },
    KEY,
    { value: 'kiro', label: 'Kiro', desc: '用 Kiro 订阅的额度' },
  ],
  agy: [{ value: 'web', label: 'Google 账号', desc: '打开浏览器登录' }],
  codex: [
    { value: 'web', label: 'ChatGPT 账号', desc: '打开浏览器登录' },
    { value: 'device', label: '设备码', desc: '远程访问时用这个' },
    KEY,
  ],
  codebuddy: [{ value: 'web', label: 'CodeBuddy 账号', desc: '打开浏览器登录' }, KEY],
  dsh: [{ value: 'web', label: 'DeepSeek 账号', desc: '从账号余额扣费' }, KEY],
  pi: [{ value: 'web', label: '订阅账号', desc: '打开浏览器登录' }, KEY],
};

const KEEP_FORM: Guard = { text: '已填的内容还没保存', keep: '继续编辑', discard: '放弃' };
const KEEP_LOGIN: Guard = { text: '登录还没完成，关闭会中断', keep: '继续登录', discard: '中断登录' };

/* ───── 账号弹窗 ───── */

function AddAccount({ onClose }: { onClose: () => void }) {
  const [target, setTarget] = useState<Target>((params.get('target') as Target) || 'claude');
  const [method, setMethod] = useState(params.get('method') || 'web');
  const [label, setLabel] = useState(params.get('dirty') ? '工作' : '');
  const [key, setKey] = useState('');
  const [waiting, setWaiting] = useState(false);
  const methods = METHODS[target];
  const isKey = method === 'key';

  if (waiting) return <LoginWaiting title="添加账号" enter={false} onClose={onClose} />;
  return (
    <Dialog
      title="添加账号"
      size="lg"
      dismiss="form"
      guard={label.trim() || key.trim() ? KEEP_FORM : null}
      onClose={onClose}
      footer={(close) => (
        <>
          <Button onClick={close}>取消</Button>
          <Button variant="primary" disabled={isKey && !key.trim()} onClick={() => (isKey ? onClose() : setWaiting(true))}>
            {isKey ? '添加账号' : '打开浏览器登录'}
          </Button>
        </>
      )}
    >
      <SegmentedControl
        className="dlg-targets"
        aria-label="添加到"
        items={TARGETS}
        value={target}
        onChange={(t) => {
          setTarget(t);
          setMethod(METHODS[t][0]!.value);
        }}
      />
      <MethodList items={methods} value={method} onChange={setMethod} />
      <div className="dlg-fields">
        {isKey && (
          <Field label="API Key">
            <TextField type="password" placeholder="sk-…" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
          </Field>
        )}
        <Field label="备注名（可选）">
          <TextField data-autofocus placeholder="例如：工作 / 个人" maxLength={40} value={label} onChange={(e) => setLabel(e.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}

const LOGIN_URL = 'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code';

function LoginWaiting({ title, enter, onClose }: { title: string; enter?: boolean; onClose: () => void }) {
  const [code, setCode] = useState('');
  return (
    <Dialog title={title} size="lg" dismiss="form" enter={enter} guard={KEEP_LOGIN} onClose={onClose} footer={(close) => <Button onClick={close}>取消登录</Button>}>
      <p className="dlg-lead"><span className="dlg-dot" aria-hidden="true" />等你在浏览器里完成登录</p>
      <div className="dlg-fields">
        <Field label="浏览器没打开？">
          <span className="dlg-row">
            <span className="dlg-url">{LOGIN_URL}</span>
            <Button>打开</Button>
            <Button>复制</Button>
          </span>
        </Field>
        <Field label="浏览器显示了授权码？">
          <span className="dlg-row">
            <TextField placeholder="粘贴到这里" autoComplete="off" value={code} onChange={(e) => setCode(e.target.value)} />
            <Button disabled={!code.trim()}>提交</Button>
          </span>
        </Field>
      </div>
    </Dialog>
  );
}

function ApiAccount({ onClose }: { onClose: () => void }) {
  const init = { label: '公司代理', url: 'https://api.example.com', key: '' };
  const [v, setV] = useState(init);
  const dirty = v.label !== init.label || v.url !== init.url || !!v.key;
  return (
    <Dialog
      title="修改 API 账号"
      size="lg"
      dismiss="form"
      guard={dirty ? KEEP_FORM : null}
      onClose={onClose}
      footer={(close) => (
        <>
          <Button onClick={close}>取消</Button>
          <Button variant="primary" disabled={!dirty} onClick={onClose}>保存修改</Button>
        </>
      )}
    >
      <div className="dlg-fields dlg-fields--two">
        <Field label="备注名（可选）">
          <TextField data-autofocus value={v.label} onChange={(e) => setV({ ...v, label: e.target.value })} />
        </Field>
        <Field label="Base URL">
          <TextField placeholder="留空 = 官方地址" value={v.url} onChange={(e) => setV({ ...v, url: e.target.value })} />
        </Field>
        <Field label="API Key" hint="留空 = 继续用原来的 Key">
          <TextField type="password" placeholder="••••••••" autoComplete="off" value={v.key} onChange={(e) => setV({ ...v, key: e.target.value })} />
        </Field>
      </div>
    </Dialog>
  );
}

function LoginFailed({ onClose }: { onClose: () => void }) {
  return (
    <Dialog
      title="重新登录：工作"
      size="md"
      dismiss="form"
      onClose={onClose}
      footer={(close) => (
        <>
          <Button onClick={close}>关闭</Button>
          <Button variant="primary" data-autofocus onClick={onClose}>重新登录</Button>
        </>
      )}
    >
      <p className="dlg-error"><Icon name="alert" size={14} />登录超时：5 分钟内没有完成授权</p>
      <p className="dlg-note">账号仍保留在列表里，重新登录后即可继续使用。</p>
    </Dialog>
  );
}

function ReadOnly({ onClose }: { onClose: () => void }) {
  const rows = [['类型', 'Claude 订阅'], ['套餐', 'Max'], ['添加时间', '2026-11-03'], ['绑定会话', '12 个']];
  return (
    <Dialog title="账号详情" size="md" dismiss="outside" onClose={onClose}>
      <dl className="dlg-dl">
        {rows.map(([k, val]) => <div key={k}><dt>{k}</dt><dd>{val}</dd></div>)}
      </dl>
    </Dialog>
  );
}

/* ───── 删除确认 ───── */

/** 单条：按钮旁气泡 */
function DeletePop({ name, onDelete, defaultOpen }: { name: string; onDelete: () => void; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(!!defaultOpen);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton size="sm" aria-label={`删除 ${name}`}><Icon name="trash" size={14} /></IconButton>
      </PopoverTrigger>
      <PopoverContent align="end" className="dlg-pop" aria-label={`删除 ${name}`}>
        <p className="dlg-pop__title">删除「{name}」？</p>
        <p className="dlg-pop__note">可在回收站里恢复，保留 30 天。</p>
        <div className="dlg-pop__btns">
          <Button size="sm" autoFocus onClick={() => setOpen(false)}>取消</Button>
          <Button size="sm" variant="danger" onClick={() => { setOpen(false); onDelete(); }}>删除会话</Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** 批量 / 不可恢复：居中卡片 */
function DeleteCard({ title, lines, action, onClose, onConfirm }: {
  title: string; lines: string[]; action: string; onClose: () => void; onConfirm: () => void;
}) {
  return (
    <Dialog
      title={title}
      size="md"
      dismiss="form"
      alert
      onClose={onClose}
      footer={(close) => (
        <>
          <Button data-autofocus onClick={close}>取消</Button>
          <Button variant="danger" className="dlg-btn-solid" onClick={() => { onConfirm(); onClose(); }}>{action}</Button>
        </>
      )}
    >
      {lines.map((l) => <p key={l} className="dlg-text">{l}</p>)}
    </Dialog>
  );
}

/* ───── 预览页 ───── */

type Open = null | 'add' | 'api' | 'login' | 'failed' | 'info' | 'bulk' | 'remove';

const SESSIONS = ['修邮件设置页保存失败', '弹窗统一方案', '整理发版说明', '排查登录超时', '窄屏侧栏错位'];
const FORMS: { id: Exclude<Open, null>; label: string; note: string }[] = [
  { id: 'add', label: '添加账号', note: '填了备注名再按 Esc 或 ✕，会先问' },
  { id: 'login', label: '登录进行中', note: '关闭前先问要不要中断' },
  { id: 'failed', label: '登录失败', note: '直接关，不问' },
  { id: 'api', label: '修改 API 账号', note: '改过内容才拦，点外面不关' },
  { id: 'info', label: '账号详情（只读）', note: '点外面就关' },
];

export default function DialogsDev() {
  const [theme, setTheme] = useState(params.get('theme') === 'light' ? 'light' : 'dark');
  const [reduce, setReduce] = useState(false);
  const [open, setOpen] = useState<Open>((['add', 'api', 'login', 'failed', 'info', 'bulk', 'remove'] as const).find((k) => k === params.get('open')) ?? null);
  const [list, setList] = useState(SESSIONS);
  const [picked, setPicked] = useState<string[]>(SESSIONS.slice(0, 3));

  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  useEffect(() => {
    if (reduce) document.documentElement.dataset.motion = 'reduce';
    else delete document.documentElement.dataset.motion;
  }, [reduce]);

  const close = () => setOpen(null);
  const drop = (names: string[]) => {
    setList((l) => l.filter((x) => !names.includes(x)));
    setPicked((p) => p.filter((x) => !names.includes(x)));
  };

  return (
    <div className="dlg-page">
      <div className="dlg-ctl">
        <Button size="sm" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? '换浅色' : '换深色'}</Button>
        <Button size="sm" aria-pressed={reduce} onClick={() => setReduce(!reduce)}>{reduce ? '恢复动效' : '减少动效'}</Button>
        <Button size="sm" onClick={() => { setList(SESSIONS); setPicked(SESSIONS.slice(0, 3)); }}>还原列表</Button>
      </div>

      <main className="dlg-main">
        <section>
          <h3 className="dlg-h">账号弹窗</h3>
          {FORMS.map((f) => (
            <div key={f.id} className="dlg-line">
              <span className="dlg-line__name">{f.label}</span>
              <span className="dlg-line__note">{f.note}</span>
              <Button size="sm" onClick={() => setOpen(f.id)}>打开</Button>
            </div>
          ))}
          <div className="dlg-line">
            <span className="dlg-line__name">移除账号（不可恢复）</span>
            <span className="dlg-line__note">居中卡片</span>
            <Button size="sm" variant="danger" onClick={() => setOpen('remove')}>移除</Button>
          </div>
        </section>

        <section>
          <div className="dlg-h dlg-h--row">
            <h3>会话</h3>
            <Button size="sm" variant="danger" disabled={!picked.length} onClick={() => setOpen('bulk')}>
              删除所选{picked.length ? ` ${picked.length} 个` : ''}
            </Button>
          </div>
          {list.map((s, i) => (
            <div key={s} className="dlg-line">
              <label className="dlg-line__pick">
                <input
                  type="checkbox"
                  checked={picked.includes(s)}
                  onChange={(e) => setPicked((p) => (e.target.checked ? [...p, s] : p.filter((x) => x !== s)))}
                />
                <span className="dlg-line__name">{s}</span>
              </label>
              <DeletePop name={s} onDelete={() => drop([s])} defaultOpen={i === 0 && params.get('open') === 'pop'} />
            </div>
          ))}
          {!list.length && <p className="dlg-note">列表空了，点上面的「还原列表」再试。</p>}
        </section>
      </main>

      {open === 'add' && <AddAccount onClose={close} />}
      {open === 'login' && <LoginWaiting title="重新登录：工作" onClose={close} />}
      {open === 'failed' && <LoginFailed onClose={close} />}
      {open === 'api' && <ApiAccount onClose={close} />}
      {open === 'info' && <ReadOnly onClose={close} />}
      {open === 'bulk' && (
        <DeleteCard
          title={`删除 ${picked.length} 个会话？`}
          lines={['可在回收站里恢复，保留 30 天。']}
          action={`删除 ${picked.length} 个会话`}
          onClose={close}
          onConfirm={() => drop(picked)}
        />
      )}
      {open === 'remove' && (
        <DeleteCard
          title="移除账号「工作」？"
          lines={['会删除本机保存的登录信息，再用需要重新登录。', '12 个绑定的会话会保留，下次发送时改用默认账号。']}
          action="移除账号"
          onClose={close}
          onConfirm={() => {}}
        />
      )}
    </div>
  );
}
