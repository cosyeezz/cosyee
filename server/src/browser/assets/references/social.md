# 社交平台搜索操作参考

本参考用于通过内置浏览器以「像真人手工操作」的方式检索 B站、抖音、小红书、YouTube、TikTok 的公开内容。所有命令中的 `{{W}}` 均为浏览器包装脚本占位符，执行时替换为实际路径。

---

## 通用规则

### 1. 搜索前检查登录态与冷却

先查看各平台状态（返回各平台的 `loggedIn`、`cooldownUntil`）：

```bash
{{W}} sites
```

- **处于冷却期（`cooldownUntil` 未过期）**：不要搜索该平台，直接跳过并告知用户。
- **未登录（`loggedIn: false`）**：请用户在浏览器面板里自行登录（Google / 海外平台若被拦截，引导使用面板工具栏的「窗口登录」），等用户确认后再继续；不要索要密码，不要尝试自动登录或绕过登录墙。

### 2. 不打扰用户的标签页规范

- 一律用 `{{W}} tab new <平台首页>` 开新标签页操作，不要改动用户当前正在看的标签页。
- 完成后用 `{{W}} tab close`（或 `{{W}} tab close <tabId>`）关闭自己打开的所有标签页（包括搜索或点击卡片时自动弹出的新标签页）。

### 3. 真人手工节奏（防风控）

- **完整手工路径**：打开平台首页 → 等待页面渲染 → `snapshot -i` 定位搜索框 → 带鼠标轨迹点击搜索框 → 输入关键词 → `press Enter`（或带轨迹点击搜索按钮）→ 等待结果出现 → 被动读取结果。不要直接拼搜索结果页 URL 打开。
- **点击一律带 `--human`**：`{{W}} click <目标> --human`，从当前光标位置沿拟人轨迹移过去再点（页面收到连续的 mousemove、mousedown、click）。不带 `--human` 的点击是光标瞬移，滚动、悬停前也可以先 `{{W}} mouse move <x> <y> --human`（坐标用 `get box <目标>` 取）。
- **输入关键词不要用 `fill` 和 `type`**：这两个命令只往输入框里塞文字，页面收不到任何按键事件，是明显的机器特征。按关键词选下面一种（已实测，事件序列和真人一致）：
  - 含中文等非 ASCII 字符：像真人从别处复制过来一样粘贴。`{{W}} clipboard write "露营装备"` 后 `{{W}} press Control+v`（macOS 用 `Meta+v`），页面收到 keydown → paste → input(insertFromPaste) → keyup。剪贴板是浏览器内部的，不会覆盖用户的系统剪贴板。
  - 纯英文 / 数字：逐键 `press`，每键之间随机停 80~250 毫秒（大写字母用 `Shift+B`，空格用 `Space`），页面收到完整的 keydown → keypress → input → keyup：

```bash
for k in c a m p i n g Space g e a r; do {{W}} press "$k" >/dev/null; sleep 0.$(printf %02d $(( RANDOM % 17 + 8 ))); done
```

  - 输入前如果框里有旧内容，先 `{{W}} press Control+a`（macOS `Meta+a`）再 `{{W}} press Backspace`，不要用 `fill` 清空。
- **停顿节奏**：每步操作之间留 1~3 秒随机停顿（`{{W}} wait 1500` ~ `{{W}} wait 2800`）；每次滚动之间停 2~5 秒（`{{W}} wait 2500` ~ `{{W}} wait 4500`）。
- **串行与跨平台间隔**：多平台搜索时严格串行，平台之间间隔至少 30 秒；同一平台避免短时间反复重搜。
- **浏览深度**：默认只看第一屏 + 最多滚动 2 屏（或翻 1~2 页）；用户明确要求看更多时最多 5 屏。
- **被动读取**：只用 `eval --stdin` 读取页面已渲染 DOM，或用 `network requests` / `network request <id> --json` 读取页面自己发出的搜索接口响应。**绝不**自行构造请求、调用平台接口或在页面内执行 `fetch`。
- **禁止互动**：不点赞、不收藏、不关注、不评论、不发布任何内容。

### 4. 风控与异常处理

- 一旦出现验证码、滑块、「访问频繁」、安全验证页或异常空白拦截：**立刻停止该平台操作，不要重试、不要尝试绕过**。
- 立即执行以下命令让该平台进入冷却，并如实告知用户：

```bash
{{W}} sites block <platform> <原因>
```

（`<platform>` 如 `bilibili` / `douyin` / `xiaohongshu` / `youtube` / `tiktok`）

### 5. 视频内容分析分工

- 搜索阶段只获取标题、作者、链接、互动数据等元信息；需要分析某条视频的具体画面或口播内容时，把视频链接交给视频理解 skill 处理，不要自己下载视频。

---

## B站（bilibili）

- **首页**：`https://www.bilibili.com/`
- **实测状态**：已登录下全流程通过，无风控。

### 搜索步骤

1. 打开首页并定位搜索框：
   - 首页搜索框的 `placeholder` 为动态热搜词（每次不同），在 `snapshot -i` 中表现为顶部的 `textbox "<热词>"`，稳定 CSS 选择器为 `input.nav-search-input`。
2. 手工输入并搜索（回车后会**自动新开一个搜索结果标签页**并切过去）：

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
{{W}} tab                                # 记录首页标签页与自动新开的搜索页标签页，结束后一并关闭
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

---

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

---

## 小红书（xiaohongshu）

- **首页**：`https://www.xiaohongshu.com/`（自动跳转至 `https://www.xiaohongshu.com/explore`）
- **实测状态**：已登录下全流程通过，无风控。

### 搜索步骤

1. 打开首页并定位搜索框：
   - 首页搜索框 `placeholder` 为动态热词，在 `snapshot -i` 中表现为 `textbox "<热词>"`，稳定 CSS 选择器为 `#search-input`（或 `input.search-input`）。
2. 手工输入并搜索（在**当前标签页**跳转结果页）：

```bash
{{W}} tab new "https://www.xiaohongshu.com/"
{{W}} wait 3200
{{W}} snapshot -i
{{W}} click '#search-input' --human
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

---

## YouTube

- **首页**：`https://www.youtube.com/`
- **实测状态**：已登录下全流程通过，无风控。

### 搜索步骤

1. 打开首页并定位搜索框：
   - 2026 版 YouTube 顶栏搜索框不再保证是旧版 `input[name="search_query"]`；在 `snapshot -i` 中表现为 `combobox "Search or ask a question"`（或中文界面下的对应 `combobox`），优先通过 `snapshot -i` 找到该 `combobox` 引用，带 `--human` 点击后逐键输入。
2. 手工输入并搜索（在**当前标签页**跳转结果页）：

```bash
{{W}} tab new "https://www.youtube.com/"
{{W}} wait 3200
{{W}} snapshot -i                        # 找到顶栏 combobox（如 "Search or ask a question"）
{{W}} click @e<搜索框引用> --human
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
- **登录影响**：已登录态下无拦截；若需登录 Google 账号，务必提醒用户使用面板工具栏的「窗口登录」。

---

## TikTok

- **首页**：`https://www.tiktok.com/`
- **实测状态**：**未登录受阻（部分验证）**，未触发验证码/滑块，但未登录时无法进入搜索流程。

### 实测现象（未登录）

1. 打开 `https://www.tiktok.com/` 后，页面 SPA 水合较慢（约需等待 5~6 秒，3.5 秒内 `snapshot -i` 可能返回 `(no interactive elements)`）。
2. 加载完成后立刻弹出强制登录弹窗 `Log in to TikTok`（标题变为 `Log in | TikTok`），包含 `button "Skip"`。
3. 点击 `Skip` 后并不会放行浏览，而是转入强制年龄门槛弹窗 `When's your birthday?`（仅有月/日/年下拉框、`Next`、`Log in` 按钮，无关闭按钮）。
4. 按 `Escape` 无法关闭该弹窗，搜索入口被完全遮挡。

### 操作要求

- 使用前必须确认 `{{W}} sites` 显示 TikTok 已登录；若未登录，**直接请用户在浏览器面板里完成登录**，不要尝试填写虚拟生日或绕过弹窗。
- **待登录后再验证项（当前未验证）**：
  - 登录后首页搜索框定位方式与结果页 URL 形态
  - 分类标签切换方式
  - 搜索结果 DOM 提取 `eval` 脚本与滚动加载每屏条数
  - 备选搜索接口路径与响应字段
  - 详情页点击/直开行为
