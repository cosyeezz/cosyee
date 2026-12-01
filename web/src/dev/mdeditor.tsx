// Markdown 编辑器调试页：http://127.0.0.1:5173/?dev=mdeditor
// 支持参数：theme=dark|light、mode=edit|split|preview、readonly=1
import { useEffect, useState } from 'react';
import '../styles/tokens.css';
import '../styles/motion.css';
import { MdEditor, type MdEditorMode } from '../ui/mdEditor/MdEditor';

const STORAGE_KEY = 'dev.mdeditor';

const SAMPLE_MD = `---
name: cosyee-md-editor
version: "1.0"
tags: [markdown, codemirror, preview, flippable]
author: Cosyee Team
summary: >
  通用 Markdown 编辑器组件示例，包含 frontmatter 键值卡、分栏拖动、
  左右互换 FLIP 动效与实时滚动同步。
---

# Markdown 编辑器组件设计

本组件提供 **编辑 / 分栏 / 预览** 三种视图，支持实时渲染、键盘无障碍操作与深浅主题自适应。

## 核心特性

- **液态分段切换**：复用 \`GooeyIndicator\`，切换视图时面板平滑交叉淡化
- **分栏分隔条**：支持鼠标拖拽与键盘 \`← / →\`（每次 2%，按住 \`Shift\` 为 10%），比例夹在 20%–80%
- **左右互换**：点击工具栏互换按钮，通过 FLIP 位移动画平滑交换编辑与预览区
- **Frontmatter 识别**：文档开头的 YAML 属性自动渲染为顶部键值小卡

### 任务清单

- [x] CodeMirror 6 懒加载与主题变量对接
- [x] 预览区按编辑区滚动比例同步
- [x] \`Ctrl / Cmd + S\` 快捷键保存回调
- [ ] 更多扩展工具栏插槽示例

> 提示：按 \`Ctrl + F\` 可在编辑区打开内嵌搜索栏；按 \`Ctrl + S\` 触发保存。

## 代码块示例

\`\`\`ts
export function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.round(Math.min(80, Math.max(20, value)));
}
\`\`\`

## 快捷键与参数表

| 操作 | 触发方式 | 说明 |
| --- | --- | --- |
| 保存文档 | \`Ctrl / Cmd + S\` | 触发 \`onSave\` 回调并清除未保存状态 |
| 细调分栏 | 分隔条聚焦 + \`← / →\` | 每次增减 2%，范围 20%–80% |
| 粗调分栏 | 分隔条聚焦 + \`Shift + ← / →\` | 每次增减 10%，范围 20%–80% |
| 查找替换 | 编辑区 \`Ctrl / Cmd + F\` | 打开 CodeMirror 顶部搜索面板 |

## 长文档滚动同步测试

1. 第一段：在分栏模式下滚动左侧编辑区，右侧预览区会按当前滚动比例同步跟随。
2. 第二段：使用 \`requestAnimationFrame\` 节流，避免高频滚动事件引发抖动。
3. 第三段：切换为「只读」模式时，工具栏自动隐藏模式切换分段，仅展示预览内容。
4. 第四段：所有动效仅受根元素 \`data-motion="reduce"\` 控制，不随系统偏好静默关闭。
`;

function parseModeParam(raw: string | null): MdEditorMode | undefined {
  return raw === 'edit' || raw === 'split' || raw === 'preview' ? raw : undefined;
}

export default function MdEditorDev() {
  const params = new URLSearchParams(location.search);
  const modeParam = parseModeParam(params.get('mode'));
  if (modeParam) {
    try {
      localStorage.setItem(`${STORAGE_KEY}.mode`, modeParam);
    } catch {
      // ignore
    }
  }

  const themeParam = params.get('theme');
  const [theme, setTheme] = useState<'dark' | 'light'>(() =>
    themeParam === 'light' || (themeParam !== 'dark' && document.documentElement.dataset.theme === 'light')
      ? 'light'
      : 'dark',
  );
  const [readOnly, setReadOnly] = useState(() => params.get('readonly') === '1');
  const [savedText, setSavedText] = useState(SAMPLE_MD);
  const [text, setText] = useState(SAMPLE_MD);
  const [saveCount, setSaveCount] = useState(0);

  const dirty = text !== savedText;

  useEffect(() => {
    if (themeParam === 'dark' || themeParam === 'light') {
      document.documentElement.dataset.theme = themeParam;
    }
  }, [themeParam]);

  const toggleTheme = () => {
    const cur = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    setTheme(next);
  };

  const handleSave = () => {
    setSavedText(text);
    setSaveCount((n) => n + 1);
  };

  return (
    <div
      style={{
        height: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: 16,
        background: 'var(--bg)',
        backgroundImage: 'var(--ambient)',
        color: 'var(--text)',
      }}
    >
      <div
        style={{
          flex: 'none',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '8px 12px',
          border: '1px solid var(--border)',
          borderRadius: 'var(--r-md)',
          background: 'var(--bg-elev)',
          fontSize: 'var(--fs-xs)',
        }}
      >
        <strong style={{ fontSize: 'var(--fs-sm)', marginRight: 8 }}>MdEditor 调试页</strong>
        <button
          type="button"
          onClick={toggleTheme}
          style={{
            height: 26,
            padding: '0 10px',
            borderRadius: 'var(--r-sm)',
            border: '1px solid var(--border-strong)',
            background: 'var(--bg)',
            color: 'var(--text)',
            cursor: 'pointer',
          }}
        >
          {theme === 'dark' ? '切换浅色' : '切换深色'}
        </button>
        <button
          type="button"
          onClick={() => setReadOnly((r) => !r)}
          style={{
            height: 26,
            padding: '0 10px',
            borderRadius: 'var(--r-sm)',
            border: '1px solid var(--border-strong)',
            background: readOnly ? 'var(--accent)' : 'var(--bg)',
            color: readOnly ? 'var(--on-accent)' : 'var(--text)',
            cursor: 'pointer',
          }}
        >
          {readOnly ? '退出只读' : '只读模式'}
        </button>
        <button
          type="button"
          onClick={() => {
            setText(SAMPLE_MD);
            setSavedText(SAMPLE_MD);
          }}
          style={{
            height: 26,
            padding: '0 10px',
            borderRadius: 'var(--r-sm)',
            border: '1px solid var(--border-strong)',
            background: 'var(--bg)',
            color: 'var(--text-2)',
            cursor: 'pointer',
          }}
        >
          重置示例
        </button>
        <span style={{ marginLeft: 'auto', color: 'var(--text-3)' }}>
          {saveCount > 0 ? `已保存 ${saveCount} 次` : '按 Ctrl+S 测试保存'}
        </span>
      </div>

      <div style={{ flex: '1 1 0', minHeight: 0 }}>
        <MdEditor
          value={text}
          onChange={setText}
          onSave={handleSave}
          readOnly={readOnly}
          dirty={dirty}
          storageKey={STORAGE_KEY}
          initialMode={modeParam ?? 'split'}
          toolbarExtra={
            !readOnly ? (
              <button
                type="button"
                onClick={handleSave}
                disabled={!dirty}
                style={{
                  height: 26,
                  padding: '0 10px',
                  borderRadius: 'var(--r-sm)',
                  border: '1px solid var(--border-strong)',
                  background: dirty ? 'var(--accent)' : 'transparent',
                  color: dirty ? 'var(--on-accent)' : 'var(--text-3)',
                  fontSize: 'var(--fs-xs)',
                  cursor: dirty ? 'pointer' : 'default',
                  opacity: dirty ? 1 : 0.6,
                }}
              >
                保存
              </button>
            ) : null
          }
        />
      </div>
    </div>
  );
}
