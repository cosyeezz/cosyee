import { useState } from 'react';
import { isRemoteHost, reqRemote } from '../../core/api';
import { Button } from '../kit/Button';
import { DiffView } from './DiffView';
import './UpstreamMerge.css';

type Preview = {
  revision: string;
  base: string | null;
  user: string;
  next: string;
  suggestion: { kind: 'merged'; text: string } | { kind: 'pending'; reason: string };
};

const reasons: Record<string, string> = {
  'no-base': '缺少共同基线', 'non-text': '包含非文本内容', limit: '超出自动合并上限',
  ambiguous: '无法唯一定位改动', conflict: '两边修改了同一处',
};

export function UpstreamMerge({ files, onMerged }: { files: string[]; onMerged: () => void }) {
  // reqRemote 在远程桌面可能转发到本机，不能用远端文件名操作本机副本。
  if (isRemoteHost()) return <div className="cz-upstream">出厂版本有更新：{files.join('、')}。请在本机比较并合并。</div>;
  return <div className="cz-upstream">
    <strong>出厂版本有更新</strong>
    {files.map(file => <MergeFile key={file} file={file} onMerged={onMerged} />)}
  </div>;
}

function MergeFile({ file, onMerged }: { file: string; onMerged: () => void }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [draft, setDraft] = useState<string>();
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState<'loading' | 'saving' | 'done'>();
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);

  async function load() {
    setBusy('loading');
    setPreview(undefined);
    setReview(false);
    setError('');
    try {
      const data = await reqRemote<Preview>('GET', `/api/evolve/merge-preview?file=${encodeURIComponent(file)}`);
      if (!data.revision || !data.suggestion) throw new Error('预览数据不完整');
      setPreview(data);
      if (data.suggestion.kind === 'pending') setDraft(old => old ?? data.user);
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取预览失败');
    } finally {
      setBusy(undefined);
    }
  }

  async function submit() {
    if (!preview || !review || busy) return;
    setBusy('saving');
    setError('');
    try {
      const { revision } = preview;
      const result = await reqRemote<{ ok: true }>('POST', '/api/evolve/merge', draft === undefined
        ? { file, revision, mode: 'auto' }
        : { file, revision, mode: 'manual', content: draft });
      if (!result.ok) throw new Error('未确认写入成功，请刷新核对');
    } catch (e) {
      if (e && typeof e === 'object' && 'status' in e && e.status === 409) {
        setStale(true);
        await load();
        return;
      }
      setReview(false);
      setBusy(undefined);
      setError(e instanceof Error ? e.message : '合并失败');
      return;
    }
    setBusy('done');
    onMerged();
  }

  const suggestion = preview?.suggestion;
  const result = draft ?? (suggestion?.kind === 'merged' ? suggestion.text : '');
  if (busy === 'done') return <span role="status">{file} 已合并</span>;
  return <div className="cz-upstream">
    <div className="cz-upstream__row">
      <code>{file}</code>
      <Button size="sm" aria-expanded={open} disabled={!!busy} onClick={() => {
        if (!open) void load();
        setOpen(!open);
      }}>{open ? '收起' : '比较并合并'}</Button>
    </div>
    {open && <>
      {busy === 'loading' && <span role="status">正在读取预览…</span>}
      {error && <div role="alert">{error} {!preview && <Button size="sm" onClick={load}>重新读取</Button>}</div>}
      {stale && <span role="status">版本已变化。{draft !== undefined && '手动稿已保留。'}请核对最新内容后再确认。</span>}
      {preview && !review && <>
        {suggestion?.kind === 'pending' && <strong>{reasons[suggestion.reason] ?? '无法自动合并'}，请手动处理。</strong>}
        {preview.base === null && <span>没有旧版可供比较，仅显示本地与新版。</span>}
        <div className="cz-upstream__versions">
          {preview.base !== null && <Version label="共同基线" text={preview.base} />}
          <Version label="我的版本" text={preview.user} />
          <Version label="出厂新版" text={preview.next} />
        </div>
      </>}
      {draft !== undefined && !review && <label>手动合并结果
        <textarea className="ui-input" rows={7} spellCheck={false} value={draft} disabled={!!busy}
          onChange={e => setDraft(e.target.value)} />
      </label>}
      {preview && <>
        {(review || draft === undefined) && <Version label={draft === undefined ? '自动合并建议' : '手动合并结果'} text={result} />}
        {review && <>
          {preview.user === result ? <strong>将保留当前本地内容，不采用新版改动。</strong> :
            <div className="cz-upstream__diff"><DiffView before={preview.user} after={result} /></div>}
          <strong>将用上述结果替换本地副本，并将本次更新标为已合并。</strong>
        </>}
        <div className="cz-upstream__row">
          {review ? <>
            <Button size="sm" disabled={!!busy} onClick={() => setReview(false)}>返回比较</Button>
            <Button size="sm" loading={busy === 'saving'} onClick={submit}>确认写入</Button>
          </> : <>
            {draft === undefined && <Button size="sm" variant="ghost" onClick={() => setDraft(result)}>手动编辑</Button>}
            <Button size="sm" onClick={() => setReview(true)}>核对写入结果</Button>
          </>}
        </div>
      </>}
    </>}
  </div>;
}

function Version({ label, text }: { label: string; text: string }) {
  return <div>{label}<pre tabIndex={0}>{text || '（空文件）'}</pre></div>;
}
