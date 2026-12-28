// @vitest-environment jsdom
import { act, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { api, type EngineInfo } from '../core/api';
import { Composer, type ComposerHandle } from '../ui/composer/Composer';
import { useDraftModelMemory } from './useDraftModelMemory';
import { useEngineData } from './useEngineData';
import { useSendWhenReady } from './useSendWhenReady';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Engine = 'codex' | 'pi';
const MODELS = ['first', 'saved'];
const submitted = vi.fn();
const sent = vi.fn<(text: string, model: string) => void>();
const flash = vi.fn<(message: string) => void>();
let requests: { account: string; reply: (models: string[]) => Promise<void>; fail: () => Promise<void> }[];
let root: Root;
let host: HTMLDivElement;

interface Props { engine?: Engine; account?: string; session?: string; saved?: string; modelKey?: string; onReady?: () => void }

/** 与 MainApp 的接线一致：真实的输入框、模型加载和草稿模型记忆 */
function Draft({ engine = 'pi', account = 'a', session = 's', saved, modelKey = 'k', onReady }: Props) {
  const composer = useRef<ComposerHandle>(null);
  const [config, setConfig] = useState<SessionConfig>({ engine, model: '', effort: 'medium' });
  const data = useEngineData(engine, account, modelKey);
  const [memory] = useState(() => (saved ? { [`${engine}:a`]: { engine, model: saved, effort: 'medium' } as SessionConfig } : {}));
  useDraftModelMemory({
    engine, draftId: session, account, memory, list: data.models, map: null, loading: data.loading, epoch: 0, setConfig,
  });
  const { waiting, wait, cancel } = useSendWhenReady({
    target: JSON.stringify([session, engine, account]), models: data.models, loading: data.loading, error: data.error,
    model: config.model, submit: useCallback(() => { submitted(); composer.current?.submit(); }, []), flash,
  });
  // 模型刚就绪、自动发送还没执行的那一刻
  const ready = !!data.models?.some((m) => m.value === config.model);
  useLayoutEffect(() => { if (ready) onReady?.(); }, [ready, onReady]);
  const beforeSend = () => {
    if (!Array.isArray(data.models)) {
      void data.refresh(false);
      if (composer.current?.hasContent()) wait(saved || config.model);
      return false;
    }
    if (!data.models.some((m) => m.value === config.model)) {
      flash('没有可用模型');
      return false;
    }
    return true;
  };
  return (
    <div onInputCapture={waiting ? () => cancel('内容有改动') : undefined}>
      {waiting && <p role="status">等待中</p>}
      <Composer
        ref={composer} sessionKey={session} beforeSend={beforeSend} onSend={(text) => sent(text, config.model)}
        onInterrupt={() => {}} running={false} pick={async () => ({ items: [], supportsMixed: false })} supportsMixed={false}
        previewInfo={async () => { throw new Error('unused'); }} previewRawUrl={() => ''} slashCommands={[]} skills={[]}
        config={config} onConfigChange={setConfig} modelList={data.models}
      />
    </div>
  );
}

beforeEach(() => {
  localStorage.clear();
  requests = [];
  vi.spyOn(api, 'engines').mockImplementation((account, _force, id) => new Promise((resolve, reject) => {
    requests.push({
      account: account!,
      reply: (models) => act(async () => resolve([{ id, models: models.map((m) => ({ id: m, name: m })) } as unknown as EngineInfo])),
      fail: () => act(async () => reject(new Error('离线'))),
    });
  }));
  submitted.mockReset();
  sent.mockReset();
  flash.mockReset();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

const show = (props: Props = {}) => act(async () => root.render(<Draft {...props} />));
const editor = () => host.querySelector<HTMLElement>('.cz-composer__editor')!;
const type = (text: string) => act(async () => {
  editor().textContent = text;
  editor().dispatchEvent(new InputEvent('input', { bubbles: true }));
});
const enter = () => act(async () => {
  editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
});
const waiting = () => !!host.querySelector('[role=status]');

it.each<[string, Props, string]>([
  ['Pi 没有记忆时用第一个模型', { engine: 'pi' }, 'first'],
  ['Pi 用记忆的模型', { engine: 'pi', saved: 'saved' }, 'saved'],
  ['Codex 没有记忆时用第一个模型', { engine: 'codex' }, 'first'],
  ['Codex 用记忆的模型', { engine: 'codex', saved: 'saved' }, 'saved'],
])('第一次回车就发出，只发一次：%s', async (_name, props, model) => {
  await show(props);
  await type('你好');
  await enter();
  expect(waiting()).toBe(true);
  expect(editor().textContent).toBe('你好');
  await enter();
  expect(requests).toHaveLength(1);
  await requests[0].reply(MODELS);
  expect(submitted).toHaveBeenCalledOnce();
  expect(sent.mock.calls).toEqual([['你好', model]]);
  expect(editor().textContent).toBe('');
  expect(waiting()).toBe(false);
  expect(flash).not.toHaveBeenCalled();
});

it('模型就绪的同时改了文字：不发送，保留文字并提示', async () => {
  const onReady = vi.fn(() => {
    editor().append('加字');
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await show({ onReady });
  await type('你好');
  await enter();
  await requests[0].reply(MODELS);
  expect(onReady).toHaveBeenCalledTimes(1);
  expect(sent).not.toHaveBeenCalled();
  expect(editor().textContent).toBe('你好加字');
  expect(flash).toHaveBeenCalledWith('内容有改动');
  await enter();
  expect(sent).toHaveBeenCalledTimes(1);
});

it.each<[string, string, () => Promise<unknown>]>([
  ['改了文字', '内容有改动', () => type('你好啊')],
  ['换账号', '已切换，刚才的消息未发送', () => show({ account: 'b' })],
  ['换引擎', '已切换，刚才的消息未发送', () => show({ engine: 'codex' })],
  ['模型来源变化', '模型信息有变化，消息未发送，请重试', () => show({ modelKey: 'k2' })],
])('等待中%s：不自动发，保留文字并提示', async (_name, message, change) => {
  await show();
  await type('你好');
  await enter();
  await change();
  expect(waiting()).toBe(false);
  await requests[0].reply(MODELS);
  expect(sent).not.toHaveBeenCalled();
  expect(editor().textContent).toContain('你好');
  expect(flash.mock.calls).toEqual([[message]]);
});

it('等待中切到别的会话：两边都不发', async () => {
  await show();
  await type('你好');
  await enter();
  await show({ session: 'other' });
  await requests[0].reply(MODELS);
  await show();
  expect(sent).not.toHaveBeenCalled();
  expect(editor().textContent).toBe('你好');
  expect(flash.mock.calls).toEqual([['已切换，刚才的消息未发送']]);
});

it('加载失败时保留文字，再按一次可以发出', async () => {
  await show();
  await type('你好');
  await enter();
  await requests[0].fail();
  expect(flash.mock.calls).toEqual([['模型加载失败，消息未发送，请重试']]);
  expect(editor().textContent).toBe('你好');
  await enter();
  expect(waiting()).toBe(true);
  await requests[1].reply(MODELS);
  expect(sent.mock.calls).toEqual([['你好', 'first']]);
});

it('界面显示的模型已不可用时不换模型发送，确认后再按才发', async () => {
  await show({ saved: 'gone' });
  await type('你好');
  await enter();
  await requests[0].reply(MODELS);
  expect(sent).not.toHaveBeenCalled();
  expect(flash.mock.calls).toEqual([['原来的模型已不可用，请确认模型后再发送']]);
  await enter();
  expect(sent.mock.calls).toEqual([['你好', 'first']]);
});

it('账号没有模型时说明原因；没有内容时只加载，不等待', async () => {
  await show();
  await enter();
  expect(waiting()).toBe(false);
  await type('你好');
  await enter();
  await requests[0].reply([]);
  expect(sent).not.toHaveBeenCalled();
  expect(waiting()).toBe(false);
  expect(flash.mock.calls).toEqual([['没有可用模型']]);
});
