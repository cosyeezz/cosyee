import { useLayoutEffect, useMemo, useState } from 'react';
import { Button, Dialog } from '../ui/kit';
import { listVms, vmAction } from '../ui/manage/vmApi';

interface Prompt {
  name: string;
  busy: boolean;
  cancel: () => void;
  start: () => void;
}

/** 仅供输入框提交；不监听后台任务、错误事件或重连。 */
export function useVmSend(scope: string, type: string, accountId: string | undefined, flash: (text: string) => void) {
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const gate = useMemo(() => {
    let pending: Promise<boolean> | undefined;
    let finish: ((ok: boolean) => void) | undefined;
    const lookup = async () => accountId ? (await listVms({ type, accountId })).find(vm =>
      vm.accounts.some(a => a.type === type && a.accountId === accountId)) : undefined;
    const prepare = () => {
      if (pending) return pending;
      pending = new Promise<boolean>(resolve => { finish = resolve; });
      const request = pending;
      const done = (ok: boolean, error?: string) => {
        if (pending !== request) return;
        finish?.(ok);
        pending = finish = undefined;
        setPrompt(null);
        if (error) flash(error);
      };
      const fail = (e: unknown) => done(false, e instanceof Error ? e.message : String(e));
      void lookup().then(vm => {
        if (pending !== request) return;
        if (!vm) return done(false, '未找到账号关联的虚拟机，请核对账号后重试');
        if (!vm.manuallyStopped) return done(true);
        let starting = false;
        const start = async () => {
          if (starting || pending !== request) return;
          starting = true;
          setPrompt(p => p && { ...p, busy: true });
          try {
            // 用户确认期间可能已改绑；不能把对原实例的授权转给另一台。
            const current = await lookup();
            if (pending !== request) return;
            if (current?.id !== vm.id) return done(false, '账号关联的虚拟机已变化，请重新发送');
            if (current.manuallyStopped) await vmAction(vm.id, 'start');
            done(true);
          } catch (e) { fail(e); }
        };
        setPrompt({ name: vm.name, busy: false, cancel: () => done(false), start });
      }).catch(fail);
      return request;
    };
    return { prepare, dispose() { finish?.(false); pending = finish = undefined; } };
  }, [scope, type, accountId, flash]);
  useLayoutEffect(() => {
    setPrompt(null);
    return gate.dispose;
  }, [gate]);
  return {
    prepareTask: accountId ? gate.prepare : undefined,
    dialog: prompt && <Dialog title="虚拟机已手动停止" dismiss="outside" busy={prompt.busy} onClose={prompt.cancel}
      footer={({ close }) => <>
        <Button onClick={close} disabled={prompt.busy}>取消</Button>
        <Button variant="primary" onClick={prompt.start} loading={prompt.busy} disabled={prompt.busy}>启动并继续</Button>
      </>}>
      虚拟机「{prompt.name}」已手动停止，请启动并继续。
    </Dialog>,
  };
}
