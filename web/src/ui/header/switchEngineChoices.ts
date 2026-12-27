import {
  MAIN_ENGINE_IDS, findModel, supportsVm, type AccountPlace, type MainEngineId, type SessionConfig,
} from '@cosyee/shared';
import type { ModelSource } from '../../app/useDraftModelMemory';
import { fitMainEffort, followsModelEffort, initialEffort, mainEffortOptions, usesDynamicCatalog } from '../../core/effort';
import { ENGINE_NAME } from '../../core/engineNames';
import { accountAvail, availText, type AvailInput } from './accountAvail';
import { handoffDefaults } from './handoffDefaults';
import { modelOptionList } from './modelPick';

type Account = { id: string; place: AccountPlace };
export interface SwitchEngineAccount extends Account, AvailInput {
  label: string;
  note?: string;
  models?: ModelSource;
  preferred?: SessionConfig;
}

export interface SwitchEngineInput {
  from: Account & { engine: MainEngineId };
  accounts: Partial<Record<MainEngineId, readonly SwitchEngineAccount[]>>;
  now: number;
}

export interface SwitchEngineChoice extends Pick<SessionConfig, 'model' | 'effort'> {
  engine: MainEngineId;
  account: Account;
  organize: Account;
}

const same = (a: Account, b: Account) => a.id === b.id && a.place === b.place;

export function sameSwitchChoice(a: SwitchEngineChoice, b: SwitchEngineChoice) {
  return a.engine === b.engine && same(a.account, b.account) && same(a.organize, b.organize)
    && a.model === b.model && a.effort === b.effort;
}

function accountOptions(engine: MainEngineId, input: SwitchEngineInput, organize = false) {
  return (input.accounts[engine] ?? []).map(a => {
    const avail = accountAvail(a, input.now);
    let reason: string | undefined;
    if (avail.state === 'disabled' || avail.state === 'out') reason = availText(avail, a.note, input.now);
    else if (a.place === 'vm' && !supportsVm(engine)) reason = '不支持虚拟机';
    else if (!organize) {
      if (engine === input.from.engine && same(a, input.from)) reason = '当前正在使用';
      else if (!a.models?.list?.length) reason = a.models?.list ? '没有可用模型' : '尚未读取模型';
    }
    return {
      account: { id: a.id, place: a.place }, label: `${a.label} · ${a.place === 'vm' ? '虚拟机' : '本机'}`,
      reason, remain: avail.remain ?? -1, models: a.models, preferred: a.preferred,
    };
  });
}

type Options = ReturnType<typeof accountOptions>;
function pick(options: Options, selected?: Account) {
  if (selected) return options.find(o => same(o.account, selected));
  return options.reduce<Options[number] | undefined>((best, o) =>
    !o.reason && (!best || o.remain > best.remain) ? o : best, undefined);
}

/** 显式选择失效不能悄悄改用另一个账号；只有未指定的字段才取默认值。 */
export function switchEngineChoices(input: SwitchEngineInput, value: Partial<SwitchEngineChoice> = {}) {
  const { from } = input;
  const engines = MAIN_ENGINE_IDS.map(id => {
    const accounts = accountOptions(id, input);
    const reason = accounts.some(a => !a.reason) ? undefined : accounts[0]?.reason ?? '没有可用账号';
    return { id, label: ENGINE_NAME[id], accounts, reason };
  });
  const target = value.engine === undefined
    ? engines.find(e => !e.reason && e.id !== from.engine) ?? engines.find(e => !e.reason) ?? engines[0]!
    : engines.find(e => e.id === value.engine) ?? { id: value.engine, accounts: [], reason: '请选择可用引擎' };
  const { id: engine, accounts } = target;
  const organizers = accountOptions(from.engine, input, true);
  const organizer = pick(organizers, value.organize ?? from);
  const selected = pick(accounts, value.account);
  const src = selected?.models;
  const models = src?.list?.length ? modelOptionList(src, null, engine).filter(m => m.id.trim()) : [];
  const defaults = selected && src?.list?.length ? handoffDefaults({
    from: selected.account.id, engine, memory: undefined, defaults: selected.preferred ?? { model: '', effort: initialEffort(engine) },
    models: { [selected.account.id]: src },
  }).target : undefined;
  const model = value.model ?? models.find(m => m.id === defaults?.model)?.id ?? models[0]?.id ?? '';
  const meta = findModel(model, src?.list);
  const efforts = src && meta ? mainEffortOptions(engine, model, src.list, 'switch').filter(o => !o.disabled
    && !meta.unsupportedEfforts?.includes(o.id) && (o.id === 'default' || meta.efforts?.includes(o.id))) : [];
  const placeholder = followsModelEffort(engine) ? 'default'
    : meta?.efforts?.length === 0 && usesDynamicCatalog(engine) ? 'none' : undefined;
  if (meta && placeholder && !efforts.length && !meta.unsupportedEfforts?.includes(placeholder)) {
    efforts.push({ id: placeholder, label: placeholder === 'default' ? '默认' : '无可选档位' });
  }
  const fitted = meta ? fitMainEffort(engine, defaults?.effort, model, src?.list) : undefined;
  const effort = value.effort ?? efforts.find(e => e.id === fitted)?.id ?? efforts[0]?.id ?? '';
  const invalidEffort = value.effort !== undefined && !efforts.some(e => e.id === effort);
  const reason = selected?.reason ?? target.reason ?? (!selected ? '请选择目标账号'
    : !models.some(m => m.id === model) || !meta ? '请选择可用模型'
    : invalidEffort ? '请选择可用的思考程度'
    : !effort ? '没有可用的思考程度'
    : !organizer || organizer.reason ? '请选择可用的整理账号' : undefined);
  const choice: SwitchEngineChoice | undefined = !reason && selected && organizer
    ? { engine, account: selected.account, model, effort, organize: organizer.account } : undefined;
  return { engines, engine, accounts, account: selected?.account ?? value.account, models, model, efforts, effort, invalidEffort,
    organizers, organize: organizer?.account ?? value.organize, reason, choice };
}
