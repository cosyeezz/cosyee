// 远程画面上的原生界面：网页里的提示框、下拉框、HTTP 登录框、选文件。
// Chrome 自己画的这些东西不在推流画面里，由服务端拦下来（cosyee_dialog / select / auth / file）交给这里显示，
// 用户回答后发 answer_*；页面自己关掉或别的设备先答了，服务端发 cosyee_dismiss，useBrowserStream 按 id 收起。
// 同一时间只显示最早的一个（后来的排队）。下拉框锚定在页面里那个下拉框的位置，其余居中盖在画面区上。
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { BrowserAuthMsg, BrowserDialogMsg, BrowserFileMsg, BrowserSelectMsg } from '@cosyee/shared';
import { api } from '../../core/api';
import { Button } from '../kit/Button';
import { TextField } from '../kit/TextField';
import type { BrowserStream } from './useBrowserStream';

type Rect = { x: number; y: number; w: number; h: number };
type Anchor = (r: Rect) => { left: number; top: number; width: number; height: number } | null;

export interface RemoteOverlaysProps {
  profile: string;
  stream: BrowserStream;
  anchor: Anchor;
  onError: (message: string) => void;
}

const host = (url: string) => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};

export function RemoteOverlays({ profile, stream, anchor, onError }: RemoteOverlaysProps) {
  const cur = stream.overlays[0];
  if (!cur) return null;
  const answer = (m: object) => {
    stream.send(m);
    stream.dropOverlay(cur.id);
  };
  if (cur.type === 'cosyee_select') return <SelectMenu key={cur.id} msg={cur} anchor={anchor} answer={answer} />;
  return (
    <div className="cz-bro" role="presentation">
      {cur.type === 'cosyee_dialog' ? (
        <DialogBox key={cur.id} msg={cur} answer={answer} />
      ) : cur.type === 'cosyee_auth' ? (
        <AuthBox key={cur.id} msg={cur} answer={answer} />
      ) : (
        <FileBox key={cur.id} msg={cur} profile={profile} answer={answer} onError={onError} />
      )}
    </div>
  );
}

/** 对话框的 Esc / Enter：Esc = 取消那个按钮，Enter 交给表单 */
function useEscape(onEscape: () => void) {
  const ref = useRef(onEscape);
  ref.current = onEscape;
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        ref.current();
      }
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, []);
}

function DialogBox({ msg, answer }: { msg: BrowserDialogMsg; answer: (m: object) => void }) {
  const [text, setText] = useState(msg.defaultValue ?? '');
  const okRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const reply = (accept: boolean) => answer({ type: 'answer_dialog', id: msg.id, accept, ...(msg.kind === 'prompt' && accept ? { text } : {}) });
  useEscape(() => reply(msg.kind === 'alert'));
  useEffect(() => {
    if (msg.kind === 'prompt') inputRef.current?.select();
    else okRef.current?.focus();
  }, [msg.kind]);
  const leave = msg.kind === 'beforeunload';
  const title = leave ? '要离开这个页面吗？' : `${host(msg.url)} 显示`;
  const body = leave ? '页面提示你所做的更改可能不会保存。' : msg.message;
  return (
    <form
      className="ui-dialog ui-dialog--sm cz-bro__box"
      role={msg.kind === 'alert' ? 'alertdialog' : 'dialog'}
      aria-modal="true"
      aria-label={title}
      onSubmit={(e) => {
        e.preventDefault();
        reply(true);
      }}
    >
      <h2 className="ui-dialog__title cz-bro__title">{title}</h2>
      {body && <p className="ui-dialog__body cz-bro__msg">{body}</p>}
      {msg.kind === 'prompt' && <TextField ref={inputRef} value={text} aria-label="输入内容" onChange={(e) => setText(e.target.value)} />}
      <div className="ui-dialog__footer">
        {msg.kind !== 'alert' && (
          <Button type="button" variant="ghost" onClick={() => reply(false)}>
            {leave ? '留在页面' : '取消'}
          </Button>
        )}
        <Button ref={okRef} type="submit" variant={leave ? 'danger' : 'primary'}>
          {leave ? '离开页面' : '确定'}
        </Button>
      </div>
    </form>
  );
}

function AuthBox({ msg, answer }: { msg: BrowserAuthMsg; answer: (m: object) => void }) {
  const [user, setUser] = useState('');
  const [pass, setPass] = useState('');
  const userRef = useRef<HTMLInputElement>(null);
  const cancel = () => answer({ type: 'answer_auth', id: msg.id, cancel: true });
  useEscape(cancel);
  useEffect(() => userRef.current?.focus(), []);
  return (
    <form
      className="ui-dialog ui-dialog--sm cz-bro__box"
      role="dialog"
      aria-modal="true"
      aria-label="登录"
      onSubmit={(e) => {
        e.preventDefault();
        answer({ type: 'answer_auth', id: msg.id, username: user, password: pass });
      }}
    >
      <h2 className="ui-dialog__title cz-bro__title">登录</h2>
      <p className="ui-dialog__body cz-bro__msg">
        {host(msg.origin)} 要求输入用户名和密码{msg.realm ? `（${msg.realm}）` : ''}。
        {msg.origin.startsWith('http:') && <span className="cz-bro__warn">这个网站的连接不安全，密码会明文发送。</span>}
      </p>
      <div className="cz-bro__fields">
        <TextField ref={userRef} value={user} placeholder="用户名" aria-label="用户名" autoComplete="off" autoCapitalize="off" spellCheck={false} onChange={(e) => setUser(e.target.value)} />
        <TextField value={pass} type="password" placeholder="密码" aria-label="密码" autoComplete="off" onChange={(e) => setPass(e.target.value)} />
      </div>
      <div className="ui-dialog__footer">
        <Button type="button" variant="ghost" onClick={cancel}>取消</Button>
        <Button type="submit" variant="primary">登录</Button>
      </div>
    </form>
  );
}

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function FileBox({ msg, profile, answer, onError }: { msg: BrowserFileMsg; profile: string; answer: (m: object) => void; onError: (m: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  /** 已上传的字节数；null = 还没开始 */
  const [sent, setSent] = useState<number | null>(null);
  const cancelled = useRef(false);
  const total = useMemo(() => files.reduce((n, f) => n + f.size, 0), [files]);
  const cancel = () => {
    cancelled.current = true;
    answer({ type: 'answer_file', id: msg.id, cancel: true });
  };
  useEscape(cancel);
  const upload = async () => {
    setSent(0);
    let base = 0;
    try {
      for (const f of files) {
        if (cancelled.current) return;
        await api.browserFile(profile, msg.id, f, (n) => setSent(base + n));
        base += f.size;
        setSent(base);
      }
      if (!cancelled.current) answer({ type: 'answer_file', id: msg.id, done: true });
    } catch (e) {
      if (cancelled.current) return;
      setSent(null);
      onError(`上传失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const busy = sent !== null;
  const pct = busy && total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0;
  return (
    <div className="ui-dialog ui-dialog--sm cz-bro__box" role="dialog" aria-modal="true" aria-label="选择文件">
      <h2 className="ui-dialog__title cz-bro__title">选择文件</h2>
      <p className="ui-dialog__body cz-bro__msg">网页要你选择{msg.multiple ? '一个或多个' : '一个'}文件。选中的文件会先传到浏览器所在的机器，再交给网页。</p>
      <input
        ref={inputRef}
        type="file"
        hidden
        multiple={msg.multiple}
        accept={msg.accept || undefined}
        onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
      />
      {files.length > 0 && (
        <ul className="cz-bro__files">
          {files.map((f) => (
            <li key={f.name + f.size}>
              <span className="cz-bro__fname">{f.name}</span>
              <span className="cz-bro__fsize">{fmtSize(f.size)}</span>
            </li>
          ))}
        </ul>
      )}
      {busy && (
        <div className="cz-bro__progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="上传进度">
          <span style={{ width: `${pct}%` }} />
        </div>
      )}
      <div className="ui-dialog__footer">
        <Button type="button" variant="ghost" onClick={cancel}>{busy ? '取消上传' : '取消'}</Button>
        {files.length === 0 ? (
          <Button type="button" variant="primary" autoFocus onClick={() => inputRef.current?.click()}>选择文件…</Button>
        ) : (
          <>
            {!busy && <Button type="button" onClick={() => inputRef.current?.click()}>重新选择</Button>}
            <Button type="button" variant="primary" loading={busy} onClick={() => void upload()}>
              {busy ? `上传中 ${pct}%` : '上传'}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

type Row = { kind: 'group'; label: string } | { kind: 'opt'; index: number; label: string; disabled: boolean; selected: boolean };

/** 原生下拉框的选项列表：贴在页面里那个下拉框下面（放不下就往上），键盘上下 / Enter / Esc */
function SelectMenu({ msg, anchor, answer }: { msg: BrowserSelectMsg; anchor: Anchor; answer: (m: object) => void }) {
  const rows = useMemo(() => {
    const out: Row[] = [];
    let group: string | undefined;
    msg.options.forEach((o, index) => {
      if (o.group && o.group !== group) out.push({ kind: 'group', label: o.group });
      group = o.group;
      out.push({ kind: 'opt', index, label: o.label, disabled: o.disabled, selected: o.selected });
    });
    return out;
  }, [msg.options]);
  const enabled = rows.filter((r): r is Extract<Row, { kind: 'opt' }> => r.kind === 'opt' && !r.disabled).map((r) => r.index);
  const [active, setActive] = useState(() => msg.options.findIndex((o) => o.selected && !o.disabled));
  const listRef = useRef<HTMLDivElement>(null);
  const pick = (index: number | null) => answer({ type: 'answer_select', id: msg.id, index });
  useEffect(() => listRef.current?.focus(), []);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') pick(null);
    else if (e.key === 'Enter' || e.key === ' ') {
      if (active >= 0) pick(active);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const at = enabled.indexOf(active);
      const next = e.key === 'ArrowDown' ? enabled[Math.min(enabled.length - 1, at + 1)] : enabled[Math.max(0, at <= 0 ? 0 : at - 1)];
      if (next !== undefined) setActive(next);
    } else if (e.key === 'Home' || e.key === 'End') {
      const next = e.key === 'Home' ? enabled[0] : enabled[enabled.length - 1];
      if (next !== undefined) setActive(next);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const a = anchor(msg.rect);
  // 下面放不下（少于 160px）且上面更宽裕时往上弹
  const layerRef = useRef<HTMLDivElement>(null);
  const [layerH, setLayerH] = useState(0);
  useEffect(() => setLayerH(layerRef.current?.clientHeight ?? 0), []);
  const below = a ? layerH - (a.top + a.height + 2) - 8 : 0;
  const up = !!a && layerH > 0 && below < 160 && a.top > below;
  const style: CSSProperties = a
    ? up
      ? { left: a.left, minWidth: Math.max(160, a.width), bottom: layerH - a.top + 2, maxHeight: a.top - 8 }
      : { left: a.left, minWidth: Math.max(160, a.width), top: a.top + a.height + 2, maxHeight: Math.max(160, below) }
    : { left: '50%', top: '12%', transform: 'translateX(-50%)', maxHeight: '76%' };
  return (
    <div ref={layerRef} className="cz-bro is-menu" role="presentation" onPointerDown={(e) => e.target === e.currentTarget && pick(null)}>
      <div
        ref={listRef}
        className="ui-menu cz-bro__menu"
        style={style}
        role="listbox"
        aria-multiselectable={msg.multiple || undefined}
        aria-activedescendant={active >= 0 ? `cz-bro-opt-${active}` : undefined}
        tabIndex={-1}
        onKeyDown={onKey}
      >
        {rows.map((r, i) =>
          r.kind === 'group' ? (
            <div key={`g${i}`} className="cz-bro__group" role="presentation">{r.label}</div>
          ) : (
            <div
              key={r.index}
              id={`cz-bro-opt-${r.index}`}
              data-i={r.index}
              role="option"
              aria-selected={r.selected}
              aria-disabled={r.disabled || undefined}
              aria-checked={r.selected || undefined}
              className={`ui-menu__item${r.index === active ? ' is-hover' : ''}`}
              onPointerEnter={() => !r.disabled && setActive(r.index)}
              onClick={() => !r.disabled && pick(r.index)}
            >
              <span className="ui-menu__label">{r.label || ' '}</span>
            </div>
          ),
        )}
      </div>
    </div>
  );
}

