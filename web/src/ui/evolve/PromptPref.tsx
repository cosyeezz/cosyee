// 「Prompt › 用户偏好」：左列直接编辑 hello/global.md（走 /api/evolve/apply，留变更记录可回退），
// 右列两栏显示主会话与子代理实际收到的文本（与运行时同一组拼装函数产出）。
import { useCallback, useEffect, useState } from 'react';
import type { EvolveFileInfo, GlobalPromptPreview } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { MdEditor } from '../mdEditor/MdEditor';
import type { EvolveData } from './PromptTab';
import { TargetDetail } from './PromptTab';

const TARGET = 'global:injection';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function PromptPref({ data, rev, kick, onNotice, onJump }: {
  data: EvolveData;
  rev: number;
  kick: number;
  onNotice: (msg: string) => void;
  onJump: (sessionId: string) => void;
}) {
  const { alive, loadChanges } = data;
  const [file, setFile] = useState<EvolveFileInfo | null>(null);
  const [draft, setDraft] = useState('');
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [view, setView] = useState<GlobalPromptPreview | null>(null);
  const [viewErr, setViewErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);

  const loadFile = useCallback(() => {
    api.evolveList(TARGET).then(
      (r) => {
        if (!alive.current) return;
        const f = r.files.find((x) => x.target === TARGET) ?? null;
        setFile(f);
        setDraft(f?.content ?? '');
        setLoadErr(f ? null : '没有找到 hello/global.md');
      },
      (e) => { if (alive.current) setLoadErr(errText(e)); },
    );
  }, [alive]);
  const loadView = useCallback(() => {
    api.evolvePromptPref().then(
      (v) => {
        if (!alive.current) return;
        if (typeof v?.main === 'string') { setView(v); setViewErr(null); } else setViewErr('返回内容不对');
      },
      (e) => { if (alive.current) setViewErr(errText(e)); },
    );
  }, [alive]);
  useEffect(() => { loadFile(); loadView(); }, [loadFile, loadView, rev, kick]);

  const limit = file?.charLimit || 300;
  const dirty = !!file && draft !== file.content;
  const over = draft.length > limit;

  const save = async () => {
    if (!file || !dirty || over || saving) return;
    setSaving(true);
    setSaveErr(null);
    try {
      const r = await api.evolveApply({ files: [{ file: file.file, before: file.content, after: draft }], reasons: ['在「用户偏好」页直接编辑'], issueIds: [] });
      if (!alive.current) return;
      onNotice(r.warnings?.length ? `已保存；${r.warnings.join('；')}` : '已保存');
      loadFile();
      loadView();
      loadChanges();
    } catch (e) {
      if (alive.current) setSaveErr(errText(e));
    } finally {
      if (alive.current) setSaving(false);
    }
  };

  return (
    <div className="cz-evolve__body cz-pp-pref">
      <section className="cz-pp-pref__edit" aria-label="编辑用户偏好">
        <header className="cz-pp-pref__head">
          <h3>用户偏好</h3>
          <code title={file?.path}>hello/global.md</code>
          <span className={`cz-pp-pref__n${over ? ' is-over' : ''}`}>{draft.length} / {limit}</span>
        </header>
        <p className="cz-pp-pref__hint">
          <Icon name="info" size={12} />
          <span>新会话立即生效，当前会话压缩后生效。主会话与子代理都会收到。</span>
        </p>
        {loadErr && !file ? (
          <div className="cz-evolve-state is-error" role="alert"><div className="cz-evolve-state__desc">读不到偏好文件：{loadErr}</div></div>
        ) : (
          <div className="cz-pp-pref__editor">
            <MdEditor
              value={draft}
              onChange={(v) => { setDraft(v); setSaveErr(null); }}
              onSave={() => void save()}
              readOnly={!file}
              dirty={dirty}
              baseFile={file?.path}
              storageKey="cz-evolve-pref"
              initialMode="edit"
              toolbarExtra={
                <button
                  type="button"
                  className="cz-evolve-btn is-small is-primary"
                  disabled={!dirty || over || saving}
                  title={over ? `超过 ${limit} 字，删减后才能保存` : undefined}
                  onClick={() => void save()}
                >
                  {saving ? '保存中…' : '保存'}
                </button>
              }
            />
          </div>
        )}
        {saveErr && <div className="cz-pp-pref__err" role="alert">保存失败：{saveErr}</div>}
        <TargetDetail target={TARGET} data={data} onNotice={onNotice} onJump={onJump} />
      </section>

      <section className="cz-pp-pref__out" aria-label="实际注入的文本">
        {viewErr && !view && <div className="cz-evolve-state is-error" role="alert"><div className="cz-evolve-state__desc">读不到注入结果：{viewErr}</div></div>}
        {!view && !viewErr && <div className="cz-evolve-dim">读取中…</div>}
        {view && (
          <>
            <Received title="主会话收到的" text={view.main} />
            <Received title="子代理收到的" text={view.sub} />
          </>
        )}
      </section>
    </div>
  );
}

function Received({ title, text }: { title: string; text: string }) {
  return (
    <div className="cz-pp-recv">
      <div className="cz-pp-recv__head"><span>{title}</span><em>{text.length} 字</em></div>
      <pre className="cz-pp-seg__text">{text || '（空，不注入）'}</pre>
    </div>
  );
}
