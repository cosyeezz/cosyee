import { useLayoutEffect, useRef, useState } from 'react';
import type { KeepLoginItem } from '@cosyee/shared';
import { Button, Dialog, Select } from '../kit';
import { Icon } from '../icons/Icon';
import { siteHost } from '../icons/serviceNames';
import { errText } from './loginClient';
import { when } from './loginTimeline';
import { isReady, LoginState, profileName, SiteMark, siteName } from './LoginControls';
import type { LoginData } from './useLoginNavigation';

interface Props {
  data: LoginData;
  choices: KeepLoginItem[];
  initial?: string;
  add: () => void;
  close: () => void;
  onOpenUrl: (url: string, profile: string) => boolean | void;
}

export function ManualLogin({ data, choices, initial, add, close, onOpenUrl }: Props) {
  const [id, setId] = useState(initial ?? choices[0]?.id);
  const item = choices.find(i => i.id === id);
  const [opened, setOpened] = useState(false);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  const ready = !!item && isReady(item, data);
  const cooling = (item?.cooldownUntil ?? 0) > data.now;
  const choosing = choices.length > 1 && !opened;
  const complete = checked && item?.status === 'in';
  useLayoutEffect(() => {
    setOpened(false);
    setChecked(false);
    setError('');
    setBusy(false);
    return () => { request.current++; };
  }, [item?.id, item?.revision, item?.profile, item?.url, ready]);

  const proceed = async () => {
    if (!item || !ready || busy) return;
    const seq = ++request.current;
    setBusy(true);
    setError('');
    try {
      if (opened) {
        const result = await data.client.check(item.id);
        if (seq !== request.current) return;
        data.updateItem(result);
        setChecked(true);
        data.load();
      } else {
        const target = await data.client.action(item.id, 'open', { revision: item.revision });
        if (seq !== request.current) return;
        if (!target?.profile || target.profile !== item.profile || target.url !== item.url) throw new Error('绑定已变化，请重新核对');
        if (onOpenUrl(target.url, target.profile) === false) throw new Error('内置浏览器暂不可用');
        setOpened(true);
      }
    } catch (e) { if (seq === request.current) setError(errText(e)); }
    finally { if (seq === request.current) setBusy(false); }
  };

  return <Dialog title="手动登录" size="md" dismiss="form" busy={busy} onClose={close}
    scrimClassName="cz-login-dialog-scrim"
    footer={<>
      {!complete && <Button variant="ghost" onClick={close} disabled={busy}>{opened ? '关闭' : '取消'}</Button>}
      {complete ? <Button variant="primary" onClick={close}>完成</Button>
        : <Button variant="primary" loading={busy} disabled={!ready || (opened && cooling)} onClick={() => void proceed()}>
          <Icon name={opened ? 'refresh' : 'login'} size={15} />{opened ? '我已登录，重新检查' : '打开网站'}
        </Button>}
    </>}>
    <div className="cz-login-form">
      {choosing && <Select aria-label="选择网站与账号" disabled={busy}
        value={id ?? ''} onValueChange={setId}
        renderValue={() => item ? <span className="cz-login-choice"><SiteMark item={item} small /><bdi>{siteName(item)}</bdi></span> : '请选择网站'}
        renderOption={o => {
          const row = choices.find(i => i.id === o.value);
          return row && <span className="cz-login-choice"><SiteMark item={row} small />
            <span>{siteName(row)}<bdi>{row.account}</bdi></span></span>;
        }}
        options={choices.map(i => ({ value: i.id, label: siteName(i) + ' · ' + i.account }))} />}
      {item ? <>
        <div className="cz-login-line">{!choosing && <SiteMark item={item} />}<strong>{siteHost(item.url)}</strong></div>
        <span><bdi>{profileName(item, data)}</bdi> · <bdi>{item.account}</bdi></span>
        {opened && !complete && <p>请在内置浏览器中完成登录，再回到这里检查。</p>}
        {checked && <div role="status"><LoginState item={item} now={data.now} /> · {item.reason}</div>}
        {!ready && <span role="alert">请先确认该账号的浏览器身份。</span>}
        {opened && cooling && <span>检查冷却至 {when(item.cooldownUntil)}</span>}
      </> : <span role="alert">原来的绑定已变化，请重新选择。</span>}
      {!opened && <div><Button variant="ghost" disabled={busy} onClick={add}>
        <Icon name="plus" size={15} />{initial ? '添加其他账号' : '添加网站'}
      </Button></div>}
      {error && <span role="alert">{error}</span>}
    </div>
  </Dialog>;
}
