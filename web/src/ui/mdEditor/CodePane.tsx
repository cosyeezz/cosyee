// CodeMirror 6 编辑区（由 MdEditor 通过 React.lazy 懒加载，不进首屏包）。
import { useEffect, useRef } from 'react';
import { Annotation, EditorState } from '@codemirror/state';
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { bracketMatching, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { tags } from '@lezer/highlight';

export interface CodePaneProps {
  value: string;
  onChange: (value: string) => void;
  onSave?: () => void;
  onScrollRatio?: (ratio: number) => void;
}

const ExternalUpdate = Annotation.define<boolean>();

const mdTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--bg)',
    color: 'var(--text)',
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--fs-sm)',
    lineHeight: '1.65',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.65',
    padding: 'var(--sp-3) 0 var(--sp-6)',
  },
  '.cm-content': {
    padding: '0 var(--sp-4) 0 var(--sp-3)',
    caretColor: 'var(--accent)',
    minHeight: '100%',
  },
  '.cm-line': {
    padding: '0 2px',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--bg)',
    color: 'var(--text-3)',
    border: 'none',
    paddingLeft: 'var(--sp-2)',
    paddingRight: 'var(--sp-2)',
    userSelect: 'none',
    fontVariantNumeric: 'tabular-nums',
    fontSize: 'var(--fs-xs)',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    minWidth: '28px',
    padding: '0 var(--sp-2) 0 var(--sp-1)',
    textAlign: 'right',
    opacity: '0.68',
  },
  '.cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--text) 4.5%, transparent)',
    borderRadius: '3px',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'transparent',
    color: 'var(--text-2)',
    opacity: '1',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent)',
    borderLeftWidth: '2px',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 28%, transparent)',
  },
  '.cm-selectionMatch': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 16%, transparent)',
    borderRadius: '2px',
  },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--warn) 24%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--warn) 55%, transparent)',
    borderRadius: '2px',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 32%, transparent)',
    outline: '1px solid var(--accent)',
  },
  '.cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 18%, transparent)',
    color: 'var(--text)',
    borderRadius: '2px',
  },
  // 搜索面板（顶部内嵌，贴合深浅两套主题）
  '.cm-panels': {
    backgroundColor: 'var(--bg-elev)',
    color: 'var(--text)',
    borderColor: 'var(--border)',
    fontFamily: 'var(--font-sans)',
    fontSize: 'var(--fs-xs)',
    zIndex: '4',
  },
  '.cm-panels.cm-panels-top': {
    borderBottom: '1px solid var(--border)',
  },
  '.cm-panels.cm-panels-bottom': {
    borderTop: '1px solid var(--border)',
  },
  '.cm-panel.cm-search': {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    padding: '8px 32px 8px 12px',
  },
  '.cm-panel.cm-search br': {
    display: 'none',
  },
  '.cm-panel.cm-search input.cm-textfield': {
    height: '26px',
    padding: '0 8px',
    border: '1px solid var(--border-strong)',
    borderRadius: 'var(--r-sm)',
    backgroundColor: 'var(--bg-input)',
    color: 'var(--text)',
    fontFamily: 'var(--font-sans)',
    fontSize: 'var(--fs-xs)',
    outline: 'none',
  },
  '.cm-panel.cm-search input.cm-textfield:focus': {
    borderColor: 'var(--accent)',
  },
  '.cm-panel.cm-search button.cm-button': {
    height: '26px',
    padding: '0 9px',
    border: '1px solid var(--border)',
    borderRadius: 'var(--r-sm)',
    backgroundImage: 'none',
    backgroundColor: 'var(--bg)',
    color: 'var(--text-2)',
    fontFamily: 'var(--font-sans)',
    fontSize: 'var(--fs-xs)',
    cursor: 'pointer',
  },
  '.cm-panel.cm-search button.cm-button:hover': {
    backgroundColor: 'var(--bg-hover)',
    color: 'var(--text)',
    borderColor: 'var(--border-strong)',
  },
  '.cm-panel.cm-search label': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    color: 'var(--text-2)',
    fontSize: 'var(--fs-xs)',
    cursor: 'pointer',
    userSelect: 'none',
  },
  '.cm-panel.cm-search button[name=close]': {
    position: 'absolute',
    top: '6px',
    right: '8px',
    width: '24px',
    height: '24px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: '0',
    borderRadius: 'var(--r-sm)',
    backgroundColor: 'transparent',
    color: 'var(--text-3)',
    fontSize: '15px',
    cursor: 'pointer',
  },
  '.cm-panel.cm-search button[name=close]:hover': {
    backgroundColor: 'var(--bg-hover)',
    color: 'var(--text)',
  },
});

// Markdown 语法配色直接复用 .cz-flow 的主题变量，深浅主题自动同步
const mdHighlight = HighlightStyle.define([
  { tag: tags.heading1, color: 'var(--cz-flow-strong)', fontWeight: '700', fontSize: '1.16em' },
  { tag: tags.heading2, color: 'var(--cz-flow-strong)', fontWeight: '650', fontSize: '1.08em' },
  { tag: [tags.heading3, tags.heading4, tags.heading5, tags.heading6, tags.heading], color: 'var(--cz-flow-strong)', fontWeight: '600' },
  { tag: tags.strong, color: 'var(--cz-flow-strong)', fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through', color: 'var(--text-3)' },
  { tag: tags.link, color: 'var(--accent)', textDecoration: 'underline' },
  { tag: tags.url, color: 'var(--accent)' },
  { tag: tags.monospace, color: 'var(--cz-flow-code)' },
  { tag: tags.quote, color: 'var(--text-2)', fontStyle: 'italic' },
  { tag: tags.list, color: 'var(--cz-hl-number)' },
  { tag: [tags.processingInstruction, tags.meta, tags.contentSeparator], color: 'var(--text-3)' },
  { tag: tags.punctuation, color: 'var(--text-3)' },
  { tag: tags.keyword, color: 'var(--cz-hl-keyword)' },
  { tag: tags.string, color: 'var(--cz-hl-string)' },
  { tag: tags.number, color: 'var(--cz-hl-number)' },
  { tag: tags.comment, color: 'var(--cz-hl-comment)', fontStyle: 'italic' },
  { tag: [tags.variableName, tags.attributeName, tags.propertyName], color: 'var(--cz-hl-attr)' },
  { tag: [tags.function(tags.variableName), tags.labelName], color: 'var(--cz-hl-title)' },
]);

export default function CodePane({ value, onChange, onSave, onScrollRatio }: CodePaneProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onScrollRatioRef = useRef(onScrollRatio);
  const initialValueRef = useRef(value);

  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onScrollRatioRef.current = onScrollRatio;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const saveBinding = {
      key: 'Mod-s',
      preventDefault: true,
      run: () => {
        if (onSaveRef.current) {
          onSaveRef.current();
          return true;
        }
        return false;
      },
    };

    const state = EditorState.create({
      doc: initialValueRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        dropCursor(),
        highlightActiveLine(),
        bracketMatching(),
        highlightSelectionMatches(),
        EditorView.lineWrapping,
        markdown(),
        syntaxHighlighting(mdHighlight),
        search({ top: true }),
        mdTheme,
        keymap.of([
          saveBinding,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          if (update.transactions.some((tr) => tr.annotation(ExternalUpdate))) return;
          onChangeRef.current(update.state.doc.toString());
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    let raf = 0;
    const scroller = view.scrollDOM;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const max = scroller.scrollHeight - scroller.clientHeight;
        const ratio = max > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / max)) : 0;
        onScrollRatioRef.current?.(ratio);
      });
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });

    return () => {
      if (raf) cancelAnimationFrame(raf);
      scroller.removeEventListener('scroll', onScroll);
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // 外部受控 value 变化时同步到文档（不重复触发 onChange）
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
      annotations: ExternalUpdate.of(true),
    });
  }, [value]);

  return <div ref={hostRef} className="cz-mde__cm" data-testid="mde-code" />;
}
