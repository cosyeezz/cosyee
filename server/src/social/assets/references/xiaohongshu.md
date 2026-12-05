## 小红书（xiaohongshu）

- **首页**：`https://www.xiaohongshu.com/`（自动跳转至 `https://www.xiaohongshu.com/explore`）
- **实测状态**：已登录下全流程通过，无风控。

### 搜索步骤

1. 打开首页并定位搜索框：
   - 首页搜索框 `placeholder` 为动态热词，在 `snapshot -i` 中表现为 `textbox "<热词>"`，**以这个 ref 为准**。2026-12 实测可见的是 `TEXTAREA#search-input-in-feeds`；旧的 `#search-input` 还在页面里但是隐藏的，点它报 not visible。
2. 手工输入并搜索（在**当前标签页**跳转结果页）：

```bash
{{W}} tab new "https://www.xiaohongshu.com/"
{{W}} wait 3200
{{W}} snapshot -i
{{W}} click @eN --human                # 上一步 snapshot 里 textbox "<热词>" 的 ref
{{W}} wait 1400
{{W}} clipboard write "露营装备"
{{W}} wait 600
{{W}} press Control+v                  # macOS 用 Meta+v
{{W}} wait 1700
{{W}} press Enter
{{W}} wait 3600
```

- **结果页 URL 形态**：`https://www.xiaohongshu.com/search_result_ai?keyword=<双重URL编码关键词>&source=web_explore_feed`
- **分类与筛选**：
  - 顶部分类（clickable generic）：`笔记`、`用户`、`问点点 ai`。
  - 下方有 `综合` 及细分子标签按钮（如 `新手必备`、`性价比` 等）。

### 取结果脚本（DOM）

**关键坑点**：每张 `section.note-item` 里有多个 `<a>`，第一个 `a[href*="/explore/<id>"]` **不带 `xsec_token`**，直接打开会失败或受限；必须优先取带 `xsec_token` 的封面/标题链接（`a[href*="xsec_token"]:not([href*="/user/profile/"])`，原始路径为 `/search_result/<id>?xsec_token=...`），再转为 `/explore/<id>?xsec_token=...`：

```bash
{{W}} eval --stdin <<'EOF'
(() => {
  const cards = [...document.querySelectorAll('section.note-item')];
  const seen = new Set();
  const out = [];
  for (const c of cards) {
    const a = c.querySelector('a[href*="xsec_token"]:not([href*="/user/profile/"])')
           || c.querySelector('a.cover[href], a[href*="/explore/"], a[href*="/search_result/"]');
    if (!a) continue;
    const rawHref = a.getAttribute('href') || '';
    const m = rawHref.match(/\/(?:explore|search_result)\/([0-9a-fA-F]+)/);
    const id = m ? m[1] : '';
    const fullUrl = new URL(rawHref, location.href).href;
    const url = id && rawHref.includes('xsec_token')
      ? `https://www.xiaohongshu.com/explore/${id}${rawHref.slice(rawHref.indexOf('?'))}`
      : fullUrl;
    if (seen.has(id || url)) continue;
    seen.add(id || url);
    const title = (c.querySelector('a.title span, .title span, .title')?.textContent || '').trim();
    const author = (c.querySelector('.author .name, .author-wrapper .name, a[href*="/user/profile/"] .name')?.textContent || '').trim();
    const date = (c.querySelector('.author .time, .author-wrapper .time')?.textContent || '').trim();
    const likes = (c.querySelector('.like-wrapper .count, .count')?.textContent || '').trim();
    const isVideo = !!c.querySelector('.play-icon, [class*="play-icon"], svg[class*="play"]');
    out.push({ title, author, url, likes, date, isVideo });
  }
  return { count: out.length, items: out };
})()
EOF
```

### 备选接口（被动读取）

- 过滤关键词：`{{W}} network requests --filter "search/notes"`
- 完整路径：`POST https://so.xiaohongshu.com/api/sns/web/v2/search/notes`
- 响应读取：`{{W}} network request <id> --json`，解析 `data.responseBody`：
  - 列表路径：`data.items[]`（单批约 20~22 条，含非笔记卡片，需过滤存在 `note_card` 的项）。
  - 单条字段：`id`、`xsec_token`、`note_card.display_title`、`note_card.type`（`normal` 图文 / `video` 视频）、`note_card.user.nickname`、`note_card.interact_info.liked_count`。
  - 拼完整可打开链接：`https://www.xiaohongshu.com/explore/${item.id}?xsec_token=${item.xsec_token}&xsec_source=pc_search`。

### 注意事项

- **虚拟滚动**：小红书搜索瀑布流采用虚拟滚动，DOM 中始终只挂载当前可视区附近的约 20~30 张 `section.note-item`（滑过去的卡片会被卸载）。若需多屏结果，**每次滚动后立即执行一次 `eval` 收集并按笔记 ID 去重**，不要滚完再一次性读 DOM。
- **打开详情页**：
  - 点击卡片（`section.note-item a.cover`）会在**当前标签页弹出详情弹层**（`#noteContainer`），URL 同步变为 `https://www.xiaohongshu.com/explore/<id>?xsec_token=...&xsec_source=pc_search`。
  - 直接 `{{W}} tab new "<带 xsec_token 的 explore 链接>"` 也能正常打开独立笔记页，标题（`#detail-title`）与正文（`#detail-desc`）均完整渲染（已实测验证）。
- **未登录影响**：本次在已登录态下实测；小红书未登录时通常会弹出登录框并限制搜索结果浏览，遇到未登录直接请用户在面板登录。

