import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { notifyPiModelsSaved } from '../../core/piModelVersions';
import { Button, Dialog, SegmentedControl, TextField, type DialogHandle } from '../kit';
import { DialogError } from './accountDialogParts';

type Catalog = { range: 'auto' | 'specified'; models: string[] };
type Load = (input: { id: string; action: 'read' | 'preview' | 'save'; range?: Catalog['range']; models?: string[] }) => Promise<Catalog>;
const modes = [{ value: 'auto', label: '自动获取' }, { value: 'specified', label: '指定模型' }] as const;
const pageSize = 100;

export function PiModelsDialog({ id, title, onClose, load }: { id: string; title: string; onClose: () => void; load: Load }) {
  const dialog = useRef<DialogHandle>(null);
  const [range, setRange] = useState<Catalog['range']>();
  const [catalog, setCatalog] = useState<string[]>();
  const [local, setLocal] = useState<string[]>([]);
  const [selected, setSelected] = useState(() => new Set<string>());
  const [initial, setInitial] = useState<{ range: Catalog['range']; selected: Set<string> }>();
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(pageSize);
  const [pending, setPending] = useState<'read' | 'preview' | 'save' | null>('read');
  const [error, setError] = useState('');
  const specified = range === 'specified';
  const saving = pending === 'save';
  // 只比较会提交的配置；搜索、预览和勾选顺序不改变配置。
  const dirty = useMemo(() => {
    if (!initial) return false;
    if (range !== initial.range) return true;
    if (!specified || selected === initial.selected) return false;
    if (selected.size !== initial.selected.size) return true;
    for (const model of selected) if (!initial.selected.has(model)) return true;
    return false;
  }, [initial, range, selected, specified]);

  const request = useCallback(async (body: Parameters<Load>[0]) => {
    setPending(body.action);
    setError('');
    try {
      const result = await load(body);
      if (!['auto', 'specified'].includes(result.range) || !Array.isArray(result.models)
        || !result.models.every(m => typeof m === 'string' && m.trim())) throw new Error('模型列表无效');
      if (body.action === 'save') {
        notifyPiModelsSaved(id);
        dialog.current?.leave();
      } else if (body.action === 'read') {
        const models = new Set(result.models);
        setInitial({ range: result.range, selected: models });
        setRange(result.range);
        setSelected(models);
        setLocal(result.models);
        if (result.range === 'auto') setCatalog(result.models);
      } else {
        // 预览只替换上游候选，不丢掉手填项和未保存的勾选。
        setCatalog(result.models);
      }
    } catch (e) {
      const action = body.action === 'save' ? '保存' : body.action === 'preview' ? '拉取' : '读取';
      setError(`${action}失败：${e instanceof Error ? e.message : '请稍后重试'}`);
    } finally {
      setPending(null);
    }
  }, [id, load]);
  const readId = useRef<string>();
  useEffect(() => {
    if (readId.current === id) return;
    readId.current = id;
    void request({ id, action: 'read' });
  }, [id, request]);

  const candidates = useMemo(() => [...new Set(specified ? [...local, ...(catalog ?? []), ...selected] : catalog)],
    [specified, local, catalog, selected]);
  const term = query.trim();
  const matches = useMemo(() => {
    const needle = term.toLowerCase();
    return needle ? candidates.filter(m => m.toLowerCase().includes(needle)) : candidates;
  }, [term, candidates]);
  const add = () => {
    if (!term || saving) return;
    setLocal(prev => [term, ...prev.filter(m => m !== term)]);
    setSelected(prev => new Set(prev).add(term));
    setQuery('');
    setLimit(pageSize);
  };
  const save = () => void request({ id, action: 'save', range, ...(specified ? { models: [...selected] } : {}) });

  return <Dialog ref={dialog} title={`管理模型：${title}`} size="lg" dismiss="form" busy={saving} onClose={onClose}
    guard={dirty ? { text: '放弃未保存的修改？', discard: '放弃修改', keep: '继续编辑' } : null}
    footer={({ close }) => <>
      <Button disabled={saving} onClick={close}>取消</Button>
      {range ? <Button variant="primary" disabled={!!pending || (specified && !selected.size)} onClick={save}>
        {saving ? '保存中…' : '保存'}
      </Button> : <Button disabled={!!pending} onClick={() => void request({ id, action: 'read' })}>重试</Button>}
    </>}>
    <div className="cz-adlg__pane">
      {pending === 'read' && <p className="cz-adlg__text" role="status">正在读取模型…</p>}
      {range && <>
        <div className="cz-pi-models__bar">
          <SegmentedControl aria-label="模型范围" items={modes} value={range} disabled={saving}
            onChange={value => { setRange(value); setLimit(pageSize); }} />
          <Button disabled={!!pending} onClick={() => void request({ id, action: 'preview' })}>
            {pending === 'preview' ? '拉取中…' : '重新拉取'}
          </Button>
        </div>
        {!specified && <p className="cz-adlg__text">保存时重新拉取，使用接口返回的全部模型。</p>}
        <div className="cz-adlg__row">
          <TextField aria-label="搜索模型" placeholder={specified ? '搜索或输入完整模型 ID' : '搜索模型'} value={query}
            disabled={saving} spellCheck={false} autoComplete="off" onChange={e => { setQuery(e.target.value); setLimit(pageSize); }} />
          {specified && <Button disabled={saving || !term || selected.has(term)} onClick={add}>添加</Button>}
        </div>
        {(specified || catalog) && <div className="cz-pi-models__bar">
          <span className="cz-adlg__note" role="status">{term ? `匹配 ${matches.length} 个` : `共 ${candidates.length} 个`}
            {specified && ` · 已选 ${selected.size} 个`}</span>
          {specified && <Button size="sm" variant="ghost" disabled={saving || !selected.size} onClick={() => setSelected(new Set())}>清空选择</Button>}
        </div>}
        <div className="cz-pi-models__list" key={`${range}:${term}`}>
          {!matches.length && <p className="cz-adlg__text">{term ? '没有匹配的模型' : !catalog ? '点击「重新拉取」查看接口模型' : '接口未返回模型'}</p>}
          {matches.slice(0, limit).map(model => specified ? <label className="ui-checkbox" key={model}>
            <input className="ui-checkbox__input" type="checkbox" checked={selected.has(model)} disabled={saving}
              onChange={() => {
                const next = new Set(selected);
                if (next.has(model)) next.delete(model); else next.add(model);
                setSelected(next);
              }} />
            <span className="ui-checkbox__box" aria-hidden="true" />{model}
          </label> : <div key={model}>{model}</div>)}
          {matches.length > limit && <Button onClick={() => setLimit(limit + pageSize)}>显示更多</Button>}
        </div>
      </>}
      {error && <DialogError>{error}</DialogError>}
    </div>
  </Dialog>;
}
