## B站（bilibili）

- **首页**：`https://www.bilibili.com/`
- **实测状态**：已登录下全流程通过，无风控。

### 搜索步骤

1. 打开首页并定位搜索框：
   - 首页搜索框的 `placeholder` 为动态热搜词（每次不同），在 `snapshot -i` 中表现为顶部的 `textbox "<热词>"`，稳定 CSS 选择器为 `input.nav-search-input`。
2. 手工输入并搜索（回车后会**新开一个搜索结果标签页**，不保证自动切过去）：

```bash
{{W}} tab new "https://www.bilibili.com/"
{{W}} wait 2800
{{W}} snapshot -i                        # 确认登录态与顶部搜索框引用
{{W}} click 'input.nav-search-input' --human
{{W}} wait 1400
{{W}} clipboard write "露营装备"
{{W}} wait 600
{{W}} press Control+v                  # macOS 用 Meta+v
{{W}} wait 1600
{{W}} press Enter
{{W}} wait 3200
{{W}} tab                                # 找到 search.bilibili.com 的标签页 id
{{W}} tab tN                             # 切过去再取结果；首页和搜索页结束后一并关闭
```

- **结果页 URL 形态**：`https://search.bilibili.com/all?keyword=<URL编码关键词>&from_source=web_search...`
- **分类与排序**：
  - 顶部分类标签（`.vui_tabs--nav-item`）：`综合`、`视频`、`番剧`、`影视`、`直播`、`专栏`、`用户`。
  - 排序按钮（`button` 角色）：`综合排序`、`最多播放`、`最新发布`、`最多弹幕`、`最多收藏`、`更多筛选`。

### 取结果脚本（DOM）

结果页第一页含约 42 张 `.bili-video-card` 卡片（其中约 3 张为推广卡片，无 `/video/BV` 链接，脚本会自动过滤）：

```bash
{{W}} eval --stdin <<'EOF'
(() => {
  const cards = [...document.querySelectorAll('.bili-video-card, .video-list-item')];
  const seen = new Set();
  const out = [];
  for (const c of cards) {
    const a = c.querySelector('a[href*="/video/BV"], a[href*="/video/av"]');
    if (!a) continue;
    const url = new URL(a.getAttribute('href'), location.href).href.split('?')[0];
    if (seen.has(url)) continue;
    seen.add(url);
    const titleEl = c.querySelector('.bili-video-card__info--tit, h3, [title]');
    const title = (titleEl?.getAttribute('title') || titleEl?.textContent || a.textContent || '').trim();
    const author = (c.querySelector('.bili-video-card__info--author') || c.querySelector('a[href*="space.bilibili.com"]'))?.textContent?.trim() || '';
    const date = (c.querySelector('.bili-video-card__info--date')?.textContent || '').trim().replace(/^[·•]\s*/, '');
    const duration = c.querySelector('.bili-video-card__stats__duration')?.textContent?.trim() || '';
    const stats = [...c.querySelectorAll('.bili-video-card__stats--item')].map(s => s.textContent?.trim()).filter(Boolean);
    out.push({ title, author, url, views: stats[0] || '', danmaku: stats[1] || '', duration, date });
  }
  return { count: out.length, items: out };
})()
EOF
```

### 备选接口（被动读取）

- 首屏默认由服务端渲染（SSR），不会发出搜索 XHR；切换排序、分类或翻页后会触发：
  - 过滤关键词：`{{W}} network requests --filter "wbi/search/type"`
  - 完整路径：`GET https://api.bilibili.com/x/web-interface/wbi/search/type`
  - 响应读取：`{{W}} network request <id> --json`，解析 `data.responseBody` 中的 `data.result[]`（常见字段：`title`、`author`、`bvid`/`arcurl`、`play`、`video_review`、`duration`、`pubdate`）。

### 注意事项

- **翻页机制**：B站搜索页是**传统分页**，不是无限滚动；滚动到底部不会自动追加新卡片，需点击底部分页按钮（`.vui_pagenation--btn-num` 或 `下一页`）。每页约 39~42 条视频。
- **打开详情页**：点击卡片会**再新开一个标签页**进入 `https://www.bilibili.com/video/BV.../`；直接 `tab new <url>` 打开纯 BV 链接同样可用，无临时 token 限制。
- **未登录影响**：本次在已登录态下实测，未登录搜索限制未实测（通常未登录时翻页或高画质播放会受限）。

