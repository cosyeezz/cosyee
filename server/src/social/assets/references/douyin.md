## 抖音（douyin）

- **首页**：`https://www.douyin.com/`（自动跳转至 `https://www.douyin.com/jingxuan`）
- **实测状态**：已登录下全流程通过，无风控。

### 搜索步骤

1. 打开首页并定位搜索框：
   - 在 `snapshot -i` 中为 `textbox "搜索你感兴趣的内容"`（旁边有 `button "搜索"`），稳定 CSS 选择器为 `input[data-e2e="searchbar-input"]`。
2. 手工输入并搜索（在**当前标签页**跳转结果页）：

```bash
{{W}} tab new "https://www.douyin.com/"
{{W}} wait 3200
{{W}} snapshot -i
{{W}} click 'input[data-e2e="searchbar-input"]' --human
{{W}} wait 1400
{{W}} clipboard write "露营装备"
{{W}} wait 600
{{W}} press Control+v                  # macOS 用 Meta+v
{{W}} wait 1700
{{W}} press Enter
{{W}} wait 3600
```

- **结果页 URL 形态**：`https://www.douyin.com/jingxuan/search/<URL编码关键词>?aid=<uuid>&type=general`
- **分类与筛选**：
  - 顶部分类（clickable generic）：`综合`、`视频`、`用户`、`直播`；布局切换：`多列`、`单列`；右侧有 `筛选` 按钮及子词标签。

### 取结果脚本（DOM）

抖音搜索卡片不是 `<a>` 标签，而是带 `id="waterfall_item_<aweme_id>"` 的 `<div>` 容器，视频链接需由 `aweme_id` 拼接为 `https://www.douyin.com/video/<aweme_id>`：

```bash
{{W}} eval --stdin <<'EOF'
(() => {
  const cards = [...document.querySelectorAll('[id^="waterfall_item_"], .search-result-card')];
  const seen = new Set();
  const out = [];
  for (const el of cards) {
    const wrap = el.id?.startsWith('waterfall_item_') ? el : el.closest('[id^="waterfall_item_"]');
    const id = wrap ? wrap.id.replace('waterfall_item_', '') : '';
    const linkEl = el.querySelector('a[href*="/video/"]');
    const url = linkEl
      ? new URL(linkEl.getAttribute('href'), location.href).href
      : (id && /^\d+$/.test(id) ? `https://www.douyin.com/video/${id}` : '');
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const lines = (el.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
    let duration = '', likes = '', title = '', author = '', date = '';
    for (const l of lines) {
      if (!duration && /^\d{1,2}:\d{2}(:\d{2})?$/.test(l)) { duration = l; continue; }
      if (!likes && /^[\d.]+[万亿]?$/.test(l)) { likes = l; continue; }
      if (!author && l.startsWith('@')) { author = l.slice(1).trim(); continue; }
      if (!date && /^[·•]\s*/.test(l)) { date = l.replace(/^[·•]\s*/, '').trim(); continue; }
      if (!title && l.length > 2) { title = l; }
    }
    out.push({ title, author, url, likes, duration, date });
  }
  return { count: out.length, items: out };
})()
EOF
```

### 备选接口（被动读取）

- 过滤关键词：`{{W}} network requests --filter "aweme/v1/web/general/search/single"`
- 完整路径：`GET https://www.douyin.com/aweme/v1/web/general/search/single/?...`
- 响应读取：`{{W}} network request <id> --json`，解析 `data.responseBody`：
  - 列表路径：`data[]`（每次请求 `count=10`，首屏页面通常自动拉取 2~3 批共约 26 条）。
  - 单条字段：`data[i].aweme_info` 下的 `aweme_id`、`desc`（标题）、`author.nickname`、`statistics.digg_count`（点赞）、`statistics.comment_count`、`create_time`（Unix 秒）。

### 注意事项

- **滚动容器**：抖音搜索页不是 `window` 滚动，而是内部容器（包裹 `#waterFallScrollContainer` 的 `.child-route-container.route-scroll-container`）滚动。直接用 `{{W}} scroll down` 可能不触发翻页；首屏加载已包含约 26 条结果，一般够用。若需加载更多，需定位包含 `#waterFallScrollContainer` 的最近可滚动祖先元素并触发其 `scrollBy`（未在关闭弹层前验证追加批次数，如未加载出新卡片可从 `network requests` 读取已拉取批次）。
- **打开详情页**：
  - 点击卡片会在**当前标签页打开页内弹层**，URL 变为追加 `&modal_id=<aweme_id>`，视频正常渲染。
  - 直接 `{{W}} tab new "https://www.douyin.com/video/<aweme_id>"` 也能正常打开独立视频页并播放（已实测验证）。
- **用户自己的观看历史**（用户说「我最近看的某个视频」时）：`{{W}} tab new "https://www.douyin.com/user/self?showTab=record"`，等约 4 秒后用 `eval` 收集 `a[href*="/video/"], a[href*="/note/"]` 的链接与 `innerText`（文字含点赞数和标题），按关键词匹配即可，最近看的排在最前；不需要走搜索流程（已实测验证）。
- **未登录影响**：本次在已登录态下实测，未登录访问搜索结果页通常更容易弹出登录框或滑块验证（未实测）。

