## YouTube

- **首页**：`https://www.youtube.com/`
- **实测状态**：已登录下全流程通过，无风控。

### 搜索步骤

1. 打开首页并定位搜索框：
   - 2026 版 YouTube 顶栏搜索框不再保证是旧版 `input[name="search_query"]`；在 `snapshot -i` 中表现为 `combobox "Search or ask a question"`（或中文界面下的对应 `combobox`），优先通过 `snapshot -i` 找到该 `combobox` 引用，点击后输入关键词。
2. 手工输入并搜索（在**当前标签页**跳转结果页）：

```bash
{{W}} tab new "https://www.youtube.com/"
{{W}} wait 3200
{{W}} snapshot -i                        # 找到顶栏 combobox（如 "Search or ask a question"）
{{W}} click @e<搜索框引用>
{{W}} wait 1400
for k in c a m p i n g Space g e a r; do {{W}} press "$k" >/dev/null; sleep 0.$(printf %02d $(( RANDOM % 17 + 8 ))); done
{{W}} wait 1600
{{W}} press Enter
{{W}} wait 3500
```

- **结果页 URL 形态**：`https://www.youtube.com/results?search_query=camping+gear`
- **分类与筛选**：
  - 顶部分类（`tab` 角色）：`All`、`Shorts`、`Unwatched`、`Videos`、`Recently uploaded`、`Live`、`Ask YouTube`。
  - 右侧有 `button "Search filters"`（可按上传时间、类型、时长、排序筛选）。

### 取结果脚本（DOM）

**注意**：在 `ytd-video-renderer` 内不要用逗号合并 `a#video-title, a[href*="/watch"]` 一次查询，否则会先匹配到封面缩略图 `a#thumbnail` 导致标题取到时长叠加文字；应按顺序 `||` 优先取 `a#video-title`：

```bash
{{W}} eval --stdin <<'EOF'
(() => {
  const cards = [...document.querySelectorAll('ytd-video-renderer')];
  const seen = new Set();
  const out = [];
  for (const c of cards) {
    const a = c.querySelector('a#video-title') || c.querySelector('h3 a[href*="/watch"]');
    if (!a) continue;
    const rawUrl = new URL(a.getAttribute('href'), location.href);
    const v = rawUrl.searchParams.get('v');
    const url = v ? `https://www.youtube.com/watch?v=${v}` : rawUrl.href.split('&pp=')[0];
    if (seen.has(url)) continue;
    seen.add(url);
    const title = (a.getAttribute('title') || a.textContent || '').trim();
    const author = (c.querySelector('ytd-channel-name a') || c.querySelector('#channel-name a') || c.querySelector('#text.ytd-channel-name'))?.textContent?.trim() || '';
    const meta = [...c.querySelectorAll('#metadata-line span, .inline-metadata-item')].map(s => s.textContent?.trim()).filter(Boolean);
    const duration = (c.querySelector('ytd-thumbnail-overlay-time-status-renderer #text') || c.querySelector('badge-shape .yt-badge-shape__text') || c.querySelector('.badge-shape-wiz__text'))?.textContent?.trim() || '';
    out.push({ title, author, url, views: meta[0] || '', date: meta[1] || '', duration });
  }
  return { count: out.length, items: out };
})()
EOF
```

### 备选接口（被动读取）

- 过滤关键词：`{{W}} network requests --filter "youtubei/v1/search"`
- 完整路径：`POST https://www.youtube.com/youtubei/v1/search?prettyPrint=false`
- 响应读取：`{{W}} network request <id> --json`，解析 `data.responseBody`：
  - 列表路径：`contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents[].itemSectionRenderer.contents[].videoRenderer`
  - 单条字段：`videoId`（拼为 `https://www.youtube.com/watch?v=<videoId>`）、`title.runs[].text`、`ownerText.runs[0].text`、`viewCountText.simpleText`、`publishedTimeText.simpleText`、`lengthText.simpleText`。

### 注意事项

- **滚动加载**：首屏一次渲染约 20 条 `ytd-video-renderer`（纵向高度超过 2400px，向下滚动 2 屏会浏览完首批结果；继续滚到底部会触发 `youtubei/v1/search` 追加下一批约 20 条）。
- **打开详情页**：点击 `ytd-video-renderer a#video-title` 会在**当前标签页**跳转至 `https://www.youtube.com/watch?v=<id>`；直接 `tab new <url>` 打开同样正常。
- **登录影响**：已登录态下无拦截；若需登录 Google 账号，执行 `{{W}} handoff "请登录 Google 账号"`，然后结束本轮回复，等用户在会话里点「继续」。

