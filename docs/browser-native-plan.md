# 内置浏览器改用真实 Chrome：问题清单与方案讨论

状态：已实施（2026-12-11），实现细节见 `docs/hello/browser/native-chrome.md`。

## 已定结论

| # | 结论 | 理由 |
|---|---|---|
| D1 | 放弃「无界面 Chrome + CDP 截图推流到前端 canvas」的方式，改用真实有界面 Chrome | 推流本质是远程桌面查看器，同内核也做不到系统 Chrome 的操作体验 |
| D2 | 不嵌入。服务端本机（Windows、Mac 相同）用普通的 Chrome 窗口，平时在后台运行，需要时调到前台；AI 通过 CDP 操作。Windows 的后台方式是留在屏幕内、完全透明、鼠标穿透 | 用户决定（2026-12-11，取代原来的 SetParent 嵌入）。没有焦点抢占、弹层被挡、宿主退出连带关闭的问题 |
| D3 | 去掉 Cosyee 自绘的收藏栏。本机只留一条窄栏：显示/收起浏览器、当前网页、AI 状态、抓取元素、身份切换、「我来操作 / 交还」。远程设备在窄栏之外再加推流画面、标签切换、后退、刷新、地址栏 | 本机直接用真实 Chrome 的标签栏和地址栏；远程看不到 Chrome 自己的界面，需要补 |
| D4 | 远程场景选 R2：Chrome 始终开在服务端，不在客户端开。其他电脑、手机、网页都用推流画面查看和操作，能完成登录验证和输入即可，不追求原生体验 | 用户决定（2026-12-11，取代当天稍早定的 R1）。客户端 Chrome 要处理断线切换、延迟放大、localhost 转发和多份登录，复杂度不值得 |
| D5 | 登录状态只有服务端一份，所有设备共用 | Chrome 只开在服务端 |
| D6 | 现有推流画面保留，供所有远程客户端和无显示器主机使用（议题 7 一并定下） | 扫码、过验证码、输入账号需要能看能点 |
| D7 | 服务端是 Mac 时的做法同 D2 | Mac 上后台隐藏运行尚未实测 |
| D8 | 取消：localhost 转回服务端、文件跨机传递、断线 60 秒切换、客户端安装 agent-browser | 只为客户端 Chrome 服务，不再需要；实测结果留作备查 |
| D9 | agent-browser 继续用，和 Chrome 同机运行（议题 3） | 没有网络延迟放大的问题 |
| D10 | 抓取元素改用 CDP Overlay 的选取高亮；截图和标记保留（议题 5） | 本机直接在 Chrome 里点选，远程在画面上点选；远程能否看到高亮待实施时验证 |
| D11 | 用户和 AI 抢操作：按「我来操作」后 AI 暂停操作当前页签，「交还」后继续 | 避免两边同时点同一个页面 |
| D12 | 远程看画面只缩放，不改服务端 Chrome 的窗口大小 | 尺寸反复变化容易被识别 |

## 页签归属与移交（已实现）

同一浏览器身份共享登录态。每个带标识的主会话和委派子代理使用独立的 agent-browser 会话，中转只向它暴露自己的页签，切页和 `@eN` 引用互不干扰。面板列出各页归属、暂停和 AI 活跃状态。面板当前查看的页和各代理的当前页分别记录。

`ownership.ts` 按身份维护归属表，以 `targetId` 记录所有者和最初借出方 `origin`。无记录的页归用户，新弹窗首次发现时继承打开它的页的归属。移交后不再按 opener 重新分配。

| 操作者 | 可移交或接管的页 | 可交给谁 |
| --- | --- | --- |
| 用户（面板） | 全部，包括暂停页 | 用户或可选代理 |
| 主会话 | 自己、用户、自己委派的子代理的未暂停页 | 用户、主会话或委派子代理 |
| 委派子代理 | 只能交出自己的未暂停页，不能接管他人的页 | 父会话或同父子代理 |

- **查看**。用 `cosyee-browser tabs list` 找到目标。各方均可用 `tabs view` 只读查看，包括暂停页。服务端临时附着 CDP 读取正文、无障碍树或截图，随后分离，不修改归属或主人的引用。
- **移交**。`manager.ts` 按身份串行处理。中转封锁目标页，最多等 2 秒排空在途命令，再变更归属并通知两端。沿用原 target，不重载页面。失败时回滚归属和当前页。`tabs take` 主动切到目标页；`tabs give`、面板分配和自动归还保留在线接收方已有的其他当前页。接收代理可用 `cosyee-browser tab <targetId>` 切入。
- **暂停**。「我来操作」只暂停当前页，切走不自动交还。中转拦截该页的输入、导航、刷新和关闭等操作。调用方有页且全部暂停时，获取 CDP 地址最多等待 30 秒，超时返回 HTTP 409，包装脚本退出 7。
- **归还**。委派结束或主会话永久删除时，`releaseCaller` 将仍持有的借页归还最初主人（已不存在则归用户），关闭自己新开且未交出的页，保留已交出的页。主会话进程空闲回收不触发释放。
- **窗口**。Windows 本机调出或切换时按所选页签定位并显示对应 Chrome 窗口，其他代理窗口留在后台。远程面板切换推流目标。调出窗口和切换画面都不移交页签。

## 现状架构（改造前）

- 服务端用 agent-browser 0.45.0（`C:/Users/dane/.cosyee/agent-browser/`）起 `--headless=new` 的 Chrome。
- 画面：CDP `Page.startScreencast` → JPEG 帧 → WebSocket（base64 + JSON）→ 前端 canvas。
- 输入：前端把鼠标、键盘合成为 CDP 输入事件发回。
- 「窗口登录」（server/src/browser/window.ts）临时关掉无界面 Chrome，用同一个 profile 起有界面 Chrome，登录完成后再切回无界面。远程客户端不可用。
- 「独立窗口」（client/src-tauri/src/browserwin.rs）只是第二个 canvas 查看器。

## 问题清单

### P1 界面（UI 丑）

仅从样式代码观察得出，尚未截图核对。

| 编号 | 问题 | 位置 |
|---|---|---|
| P1.1 | 顶部叠了四层：页签栏、工具条、收藏栏、抓取提示条，每层都有底边框，比 Chrome 的两层结构更碎、更挤 | web/src/ui/browser/BrowserPanel.css:1-100、:390-525；BrowserPanel.tsx:345-360 |
| P1.2 | 页签固定 168px，没有网站图标和加载状态 | web/src/ui/browser/BrowserTabs.tsx |
| P1.3 | 工具条按钮 28px，没有分组 | BrowserPanel.css |
| P1.4 | 画面等比缩放后居中，四周可能留出 `--bg-elev` 色的黑边 | web/src/ui/browser/BrowserView.tsx:166-172 |

### P2 操作体验（与系统 Chrome 有差距）

| 编号 | 问题 | 性质 | 位置 |
|---|---|---|---|
| P2.1 | 推流延迟和画质损失：JPEG q80、上限 30fps、ack 节流（同一时刻只有 1 帧在传）、base64 + JSON 文本帧、前端主线程串行解码再 ack | 机制 + 参数 | server/src/browser/manager.ts:959；web/src/ui/browser/useBrowserStream.ts:125-159 |
| P2.2 | Chrome 自带的界面全部缺失：右键菜单（还被 preventDefault 拦掉）、select 弹层、alert/confirm/prompt、文件上传、下载、拖放、Ctrl+F、Ctrl+滚轮缩放、光标形状、滚动条 | 机制 | BrowserView.tsx:182；全仓没有 javascriptDialog / fileChooser / setDownloadBehavior 的处理 |
| P2.3 | 视口跟随面板大小：ResizeObserver + 200ms 防抖，改视口要走 CLI 并重启 screencast，过程中卡顿、闪烁 | 机制 + 实现 | BrowserView.tsx:37-59 |
| P2.4 | DPR 只有 1 和 2 两档，系统缩放 125% 的屏幕会取 1 倍，画面发糊；CDP 的 maxWidth 用的是 CSS 视口，可能把 2 倍采集压回 1 倍（推断，未验证） | 实现 | manager.ts:838-847；useBrowserStream.ts:130-137 |
| P2.5 | 切标签、前进后退、刷新、改视口、抓取悬停都要起一个 agent-browser 进程，且串行执行，每条约 100ms | 实现 | manager.ts:5、543-547、809-847、1317-1320 |
| P2.6 | 中文输入法只走合成键盘事件，没有用 Input.imeSetComposition / insertText | 实现 | web/src/ui/browser/input.ts |

### P3 机器人识别

结论：主要原因是配置和行为，不是 CDP 本身必然导致。实测启动参数（Chrome 158.0.8127.108）里没有 `--enable-automation`；有 `--disable-blink-features=AutomationControlled`，所以 webdriver 为 false。

| 编号 | 风险 | 问题 | 位置 |
|---|---|---|---|
| P3.1 | 高 | 启动参数 `--user-agent=...` 把 UA-CH 高熵值清空了：getHighEntropyValues 返回的 architecture、bitness、platformVersion、uaFullVersion 都是空字符串，fullVersionList 是空数组，而低熵的 brands 正常，两者自相矛盾 | server/src/browser/skill.ts:140-146、:495、:521 |
| P3.2 | 高（Chrome 升级后） | UA 缓存在 `~/.cosyee/browser/ua.txt`，只在文件不存在时写入；Chrome 升级后 UA 里的版本和 sec-ch-ua 对不上 | skill.ts:474-482；manager.ts:559-570 |
| P3.3 | 中高 | 窗口登录（有界面、不传 UA 和 screen-info）和自动化（无界面、固定 UA 和屏幕）指纹不同，同一账号的特征来回突变 | window.ts:41-52 |
| P3.4 | 中 | `--screen-info` 固定 2560×1440，workArea 没有生效；视口上限 3840×2160，与屏幕无关，面板拉高时会出现 innerHeight/outerHeight 大于 screen.height 这种不可能的几何关系 | manager.ts:838-846；BrowserView.tsx:48-57 |
| P3.5 | 中低 | 默认带 `--hide-scrollbars`；没有 GPU 的主机会因 `--enable-unsafe-swiftshader` 退到 SwiftShader（本机有真 GPU，未触发） | skill.ts |
| P3.6 | 低 | 后台标签固定调用 `Runtime.enable`，但 Runtime.evaluate 并不需要它；活动页是否也常开 Runtime 未确认 | server/src/browser/cdpTab.ts:373 |
| P3.7 | 行为 | social skill 让用 `click @e3 --human`（3 个参数），包装脚本 HUMAN_AWK 只认 2 个参数，于是走成原生点击，按住时间约 1ms；原生 fill/type 只发 insertText；视频页直接打开深链接，停留 3-6 秒，没有鼠标轨迹；browser skill 还在教 fill，和 social skill 说法不一致 | skill.ts:197-201、:278-279；cdpTab.ts:32、:419；browser/assets/SKILL.md:25；social/assets/SKILL.md:52-71 |
| P3.8 | 中高，程序无法解决 | 2026-12-11 经系统代理查询一次：出口在洛杉矶，时区 America/Los_Angeles，与系统时区、系统区域 en-US 一致。但出口 IP 属于机房（AS36352 HostPapa），不是家庭宽带，网站容易据此提高验证强度。内置浏览器各身份的语言设置不统一：有的是 zh-CN,zh，有的是 en-US,en | 系统代理 127.0.0.1:10808；各 profile 的 Preferences |

已知坑：有界面 Chrome 用 `--remote-debugging-port=0` 时 navigator.webdriver 会变成 true（Chrome 158 实测），固定端口则为 false（window.ts:6-7）。

### 换成真实 Chrome 后各问题的去向（初判）

- 自然消失：P1.4、P2.1-P2.4、P2.6、P3.4、P3.5，以及 P3.1、P3.3（不再需要伪造 UA 和屏幕信息，两条路径合为一条）。
- 仍需处理：P1.1-P1.3（应用内面板保留哪些内容取决于呈现方式）、P2.5（控制通道改成常驻 CDP 连接）、P3.2（如果不再覆盖 UA 则自然消失）、P3.6、P3.7、P3.8。
- 新问题：远程客户端怎么看到、怎么操作；Chrome 窗口与应用窗口的关系；用户手动操作与 agent 操作抢同一个页面；抓取元素功能的交互入口。

## 可行性实测（2026-12-10，Chrome 158.0.8127.108，Windows 11）

脚本和原始数据在 `C:/Users/dane/AppData/Local/Temp/cosyee-spike/{offscreen,embed}/`，均在仓库外。测试环境：单块屏幕 1920×1018，96 DPI，系统文字缩放 110%（页面 dpr=1.1），150% 物理缩放未能复现。全程 navigator.webdriver 为 false。

### 屏幕外后台运行：可行

- 启动参数 `--window-position` 直接放到屏幕外：启动过程在屏幕上出现 0 次；1s、5s、60s 后都没被拉回。Browser.setWindowBounds 和 SetWindowPos 两种方式同样稳定。
- 页面状态：放在屏幕外时 visibilityState=visible，rAF 约 33 次/秒，setInterval 不降频，截图正常。对照组中，最小化和 SW_HIDE 都会变成 hidden、rAF=0、截图 5s 超时，所以不能用这两种方式隐藏。
- AI 输入：CDP 点击、insertText、按键、滚轮的事件都是 isTrusted=true；前台窗口和鼠标光标都没有变化。Emulation.setFocusEmulationEnabled 之后 document.hasFocus()=true，且不抢前台。
- 任务栏：单独设 WS_EX_TOOLWINDOW 去不掉任务栏图标；ITaskbarList::DeleteTab 能完全去掉，导航、新开标签之后也不会回来。Alt+Tab 隐藏需要 WS_EX_TOOLWINDOW，尚未人工确认。
- 露出点：
  - 带 features 的 window.open 新窗口，在 targetCreated 后立即 setWindowBounds 移走，屏幕上闪现 ≤15ms（1 帧）。用 JS 改坐标无效，Chrome 会把坐标限制回屏幕内。不带 features 的会作为新标签打开，0 闪现。
  - 权限气泡（如地理位置）默认会弹到主屏上；加 `--deny-permission-prompts` 后不再弹出，需要权限时用 CDP 授予。
  - 文件上传（setInterceptFileChooserDialog + setFileInputFiles）、alert/confirm、window.print 都不会在屏幕上出现窗口。
- 稳定性：屏幕外运行 2 分钟，13 次点击和截图全部正常。
- 坐标：CDP 和启动参数使用 DIP，Win32 使用物理像素；计算屏幕外位置时要按所有屏幕中最大的缩放比留出余量。

### 嵌入宿主窗口：可行，推荐 SetParent

- 宿主：自写的 WinForms 窗口，Per-Monitor V2 DPI 感知，与 Tauri 一致。
- SetParent（改为 WS_CHILD）和 owned window 两种方式都能用。推荐 SetParent，理由：移动和最小化由系统自动跟随，自动按面板裁剪，PrintWindow 能截到画面；owned 方式需要自己同步位置和 Z 序，快速拖动会滞后。
- 以下 SendInput 真实输入测试全部通过：点击、英文输入、滚轮、宿主文本框与 Chrome 之间来回切换焦点、右键菜单、select 下拉、Ctrl+F、Ctrl+滚轮缩放、移动、改大小、最小化后还原、连续 2 分钟导航和输入。
- 从宿主拆回到屏幕外后台，再嵌回宿主，重复 2 轮，CDP 点击和截图都正常。
- 坑：
  - Chrome 自己画的 `- □ ×` 按钮去不掉，误点 × 会关掉浏览器。
  - Ctrl+N、window.open、把标签拖出来，都会生成独立的顶层窗口，跑到宿主外面。
  - SetParent 之后页面读到的 outerWidth 和 screenX 为 0。
  - 按类名查找窗口会误抓气泡窗口，必须同时按样式和尺寸过滤。
- `--app=URL` 模式：没有标签栏和地址栏，只剩 38px 标题栏；普通模式顶部占 101px。
- 人工确认（用户，SetParent 模式）：中文输入法、焦点切换、拖动和缩放都没有发现问题。唯一的现象是 window.open 弹出窗口的地址栏不能输入，这是 Chrome 弹出窗口本身的行为（弹出窗口的地址栏是只读的），与嵌入无关。
- 尚未验证：
  - 150% 物理缩放屏的清晰度。
  - 放进真实 Tauri（WebView2）窗口后：应用自己的弹层能否盖住浏览器面板（airspace 问题）、WebView2 与 Chrome 之间的焦点切换。

### 嵌入真实 Cosyee（Tauri）窗口

产物位置：`cosyee-spike/tauri/`。

- 窗口结构：`Tauri Window` → `WRY_WEBVIEW`（窗口化子 HWND，不带 WS_CLIPSIBLINGS）→ msedgewebview2。主窗口是 Per-Monitor V2 DPI 感知。
- 嵌入：用 SetParent 挂到 Tauri 顶层窗口，HWND_TOP 置顶后显示在 WebView2 上方，不会被盖住；DPR 与窗口 DPI 一致。
- 能正常用的操作：点击、英文输入、滚轮、右键菜单；拆回屏幕外后台 2 轮，CDP 都正常；拆下来以后 Cosyee 画面完全恢复。
- **焦点抢占（关键问题）**：Tauri 窗口一被激活（例如 select 下拉框关闭后，或者点进 Chrome 区域），WRY 会把 Win32 键盘焦点交回 msedgewebview2。结果是 Chrome 页面上看起来已经获得焦点，实际按键却会打进 Cosyee。处理办法是在 Tauri 侧拦截 WM_SETFOCUS/WM_ACTIVATE：焦点应该在 Chrome 时，不让 WRY 抢回去。select 下拉框打开期间，焦点为空，方向键无效。
- **宿主退出会连带关掉 Chrome**：无论宿主是正常关闭还是被强杀，父窗口销毁时 Chrome 窗口都会被销毁，Chrome 随之退出，CDP 断开。正常退出前先拆回屏幕外，Chrome 可以存活。崩溃的情况需要另想办法，比如常驻一个保活窗口，或者由独立的守护进程负责拆离。
- airspace：Cosyee 前端里的弹层，结构上不可能盖住嵌入的 Chrome。要么做成原生窗口，要么在打开弹层时把 Chrome 移开，用截图占位。实际遮挡情况等人工确认，脚本是 `tauri/manual-tauri.ps1`。
- 人工确认（用户）：在 Cosyee 输入框和嵌入的 Chrome 之间来回切换，中英文输入都落在正确位置，没有复现焦点抢占。自动化里看到的抢占发生在 select 下拉框关闭之后，实施时要专门处理并做回归测试。窗口移动跟随属于系统层面的父子窗口行为，与 Cosyee 的代码版本无关，模拟宿主里已经验证过，这里不再重复测。

### 屏幕外 Chrome 推流给远程用户：可行（2026-12-11）

产物：`cosyee-spike/cast/`。本机回环测试，未叠加公网延迟。全程没有调用 Runtime.enable；推流期间 webdriver=false、visibilityState=visible、hasFocus()=true。

- 推流：屏幕外与屏幕内基本一致。动画约 32 fps（单帧约 35 KB），滚动约 12.5 fps，静止时不出帧；点击到画面变化中位 37 ms；连续 2 分钟不中断。后台标签不出帧，切回后自动恢复，不用重启推流。
- 坐标：不改窗口和视口，只缩放画面，在 1280×800 和 390×700 两种查看尺寸下点 20px 目标都是 25/25 命中。
- 输入：逐字按键、insertText、退格、Tab、回车、1100 字长文本都正常，isTrusted=true。中文用 imeSetComposition 加 insertText，事件齐全，但 compositionend 的 isTrusted=false；直接 insertText 提交整句没有这个问题，推荐后者。
- 拖滑块能通过自写的本地测试页。该页只判断滑块是否拖到头，没有机器人识别；**真实网站的验证码没有测过**，验收时必须由人工远程操作真实验证码来确认。与真实鼠标相比有两处不同：按下和拖动时 pressure 为 0（真实鼠标 0.5）；screenX 为负数（窗口在屏幕外）。**screenX 为负对 AI 的所有后台操作都成立，不只是滑块**，需要处理。
- 画面里看不到、必须单独处理的原生界面：

| 内容 | 处理办法（均实测有效） |
|---|---|
| select 下拉列表 | 读出选项，由 Cosyee 显示列表；或用键盘方向键加回车选择 |
| alert / confirm | Page.javascriptDialogOpening → Page.handleJavaScriptDialog。不处理时页面会卡住 |
| 文件选择 | Page.setInterceptFileChooserDialog → 上传到服务端 → DOM.setFileInputFiles |
| HTTP Basic 登录框 | Fetch.enable(handleAuthRequests) → Fetch.continueWithAuth。不处理时一直白屏 |
| window.open 弹窗（第三方登录常见） | Target.targetCreated 按 openerId 识别 → 移到屏幕外 → 作为单独目标推流和输入 |
| 浏览器原生右键菜单 | 没有 CDP 事件，不支持；网页自己画的右键菜单正常 |

### 后台隐藏方式与前后台切换：改用透明窗口（2026-12-11）

产物：`cosyee-spike/front/`。单块屏幕、dpr=1.1 下测得，多屏和 150% 缩放未测。全程 webdriver=false。

**推荐：窗口留在屏幕内的正常位置，完全透明且鼠标穿透，取代「放到屏幕外」。**

- 做法：WS_EX_LAYERED（alpha=0）+ WS_EX_TRANSPARENT + WS_EX_TOOLWINDOW + ITaskbarList::DeleteTab + HWND_BOTTOM + SWP_NOACTIVATE。先在屏幕外启动，设好透明再移进来，主窗口 0 次闪现。
- 窗口坐标、鼠标坐标、屏幕尺寸、媒体查询与正常前台窗口逐项一致。不能用 Emulation.setDeviceMetricsOverride 修坐标：window.screenX 变正了，但鼠标事件的 screenX 仍为负，屏幕尺寸也对不上，自相矛盾。
- 用户看不到也点不到；被其他窗口完全盖住时，画面、截图、推流（约 32 fps）、输入都正常，需要 `--disable-backgrounding-occluded-windows`。
- 新 profile 首次启动时，Chrome 会弹一个 377×112 的气泡窗，要一并隐藏。
- 按压力度：dispatchMouseEvent 按下和移动时传 `force: 0.5`，pressure 与真实鼠标一致，无副作用。
- 前后台切换：10 次循环，每次约 5-24 ms，样式和任务栏图标无残留，CDP 和推流不断。**测试脚本从后台进程调用 SetForegroundWindow 被系统拒绝**，窗口没有真正到最前；由用户点击 Cosyee 触发应不受限制（推断），实施时首先验证。
- 最小化：SetWinEventHook 约 9 ms 发现；取消最小化并转成透明后台后恢复正常，约 240 ms。
- 点 ×：删系统菜单拦不住。另留一个透明的保活窗口，主窗口关掉后 Chrome 不退出、CDP 不断、会话 Cookie 不丢；关掉的标签要按记录重新打开。没有保活窗口时 Chrome 会退出，重启约 0.5 秒并能恢复标签，但会话 Cookie 丢失，部分网站要重新登录。

### localhost 转回服务端：有条件可行（2026-12-11）

> 只适用于 R1，已不采用，留作备查（见 D4、D8）。

产物：`cosyee-spike/localhost/`。用两个回环地址在一台机器上模拟客户端和服务端，尚未跨真实机器验证。

- 有效做法：`--proxy-server` 指向客户端程序提供的本地代理，并用 `--proxy-bypass-list` 带上 `<-loopback>`。localhost、127.0.0.1、[::1]、foo.localhost 都转到服务端；POST、SSE、WebSocket、Vite 热更新、Service Worker 正常；origin、isSecureContext 与直连一致，webdriver 为 false。自签名 https 与直连一样会报证书错误。
- 无效做法：`--proxy-pac-url`。Chrome 158 在执行 PAC 之前就绕过了回环地址。
- **`--proxy-server` 会覆盖系统代理**。本机系统代理 127.0.0.1:10808 处于启用状态，直接覆盖会让依赖代理的网站打不开。两种参数：
  - 系统没有代理：`--proxy-server=socks5://127.0.0.1:<端口>` 加 `--proxy-bypass-list=*;<-loopback>`。外网不经过本地代理，本地代理停掉只影响 localhost。
  - 系统有代理：`--proxy-server=http://127.0.0.1:<端口>` 加 `--proxy-bypass-list=<-loopback>`。本地代理把回环转到服务端，其余转给系统代理。代价：本地代理停掉时这个 Chrome 的所有网页都打不开（推断）。系统代理用自动配置脚本（AutoConfigURL）的情况未测。
- 本地代理停掉时，localhost 报 `ERR_PROXY_CONNECTION_FAILED`，不会误开客户端自己的服务；同端口恢复后刷新即可。
- 运行中切换转发目标不用重启 Chrome，但必须同时断开已有的回环连接，否则会复用旧连接。
- 只有远程使用客户端 Chrome 时才加这些参数；服务端本机的 Chrome 不加，照常使用系统代理。

### 控制指令经网络中转：可行，但延迟会被放大（2026-12-11）

> 只适用于 R1，已不采用，留作备查（见 D4、D8）。

产物：`cosyee-spike/relay/`（原始数据 results.json）。一台机器上两个进程模拟，隧道由客户端主动连服务端；每项只测了一次，尚未跨真实机器验证。

- agent-browser 0.45.0 用 `--cdp <中转端口>` 连接，用法不变，14 种操作在附加 0 / 50 / 200 ms 往返延迟下全部成功；navigator.webdriver 为 false。
- 一条命令内部有多次 CDP 往返，所以延迟成倍放大：

| 命令 | 直连 | 中转 0 ms | 中转 50 ms | 中转 200 ms |
|---|---|---|---|---|
| snapshot -i | 23 ms | 30 ms | 635 ms | 2167 ms |
| click | 24 ms | 28 ms | 764 ms | 7608 ms |
| type（11 字符） | 48 ms | 39 ms | 1382 ms | 4774 ms |
| screenshot | 178 ms | 168 ms | 217 ms | 1028 ms |

- 大数据量：9.28 MB 整页截图（隧道单帧 12.97 MB）和 4500 个交互元素的快照都完整通过。server.ts 主连接的 maxPayload 只有 1 MB，中转要用单独的连接并放宽上限。
- 断线时中转层必须立即关闭上游 CDP 连接，未恢复期间对新请求返回 503：命令约 20 ms 内报错，重连后原标签和页面状态都在，没有另起 Chrome。反例是保持连接并缓冲：命令卡 21-30 秒，重连后会话永久失效（`Session with given id not found.`），因为 CDP sessionId 绑定在单条连接上。
- agent-browser 0.45.0 切标签只认 `t1` 这种编号，不认整数。

## 远程场景（议题 2，已定：见 D4-D8）

背景：真 Chrome 只能嵌进同一台机器的窗口。从别的机器连进来时，浏览器开在服务端那台机器上，客户端嵌不进来。

- R1 浏览器跟着人走：浏览器开在客户端机器上，服务端 AI 经现有 Cosyee 连接中转 CDP 指令（客户端不需要把 Chrome 端口暴露到网络）。远程时也是原生体验。代价：客户端离线或休眠时 AI 没有浏览器可用；每台机器各一份登录状态；手机和网页端无法运行 Chrome；服务端 AI 每步都要走一趟网络（AI 操作对延迟不敏感）。
- R2 浏览器留在服务端：服务端本机用 Cosyee 时直接嵌入；远程时退回画面推流。AI 随时可用、登录状态只有一份，网站看到的始终是真 Chrome。代价是远程体验仍受推流限制：中文输入需本机输入法成句后发送（候选框不贴页面光标）、延迟几十到一百多毫秒可缓解不可消除、地址栏/标签栏/下拉框弹层/右键菜单/文件选择框只能由 Cosyee 仿造。
- R3 远程只给截图：AI 照常操作，需要亲手操作时回服务端本机。最简单，但远程无法自己点。

AI 看浏览器内容的方式：一直是经 CDP 一问一答地取数据（截图、可访问性树/元素树、页面文字、控制台与网络），不是持续画面流。R1 只是让这些数据经网络中转，AI 侧用法不变。Chrome 截图的图片数据只在内存里经客户端转发，不落盘到客户端。

最终选 R2（见 D4）。

讨论过但未采用的设想：选 R1，但要能自动判断——远程操作时用客户端本机浏览器，本地操作时用服务端浏览器；远程会话结束后回退到服务端浏览器，即「本地作为备选」，仅在远程情况下用。

## 风控优化手段清单（要保留）

| 识别点 | 风险 | 处理 |
|---|---|---|
| AI 的操作方式（最高） | 鼠标无轨迹直接点中、按下→松开只有 1ms 量级、文字一次性整段出现 | 模拟真人：移动轨迹、按住时长、逐字输入带随机间隔 |
| 页面内自动化标记 | navigator.webdriver | 实测为 false，保持不使用 --enable-automation、不用 0 端口（端口 0 会让 webdriver 变 true） |
| 调试功能可被页面察觉 | 经典检测手法（console.debug getter 等） | Chrome 158 实测 0 命中；只开必要的域，避免常开 Runtime.enable（P3.6） |
| 网站扫描本机调试端口 | 网页尝试连 127.0.0.1 上的调试口 | 未做（仍使用 `127.0.0.1` 随机空闲端口 `--remote-debugging-port=<port>`） |
| 事件细节 | CDP 点击 isTrusted=true，但压力值、移动距离等可能与真鼠标有差别 | 已做：中转与推流层对 `Input.dispatchMouseEvent`（按下及按住拖动）补 `force: 0.5`，与真鼠标 pressure 一致 |
| 网络出口 | 登录与 AI 操作是否同一 IP | 已选 R2：AI 与服务端同 IP，与用户远程本机登录可能不同（机房 IP 出口属网络层问题，未做） |

另：
- UA 覆盖与版本刷新（P3.1、P3.2）：有界面模式不再覆盖 UA、不传 `--user-agent`，中转层还会短路 `Emulation.setUserAgentOverride` 和 `Network.setUserAgentOverride` 返回 `{}`；仅无桌面 Linux 兜底 `--headless=new` 时按当前 Chrome 版本动态生成 UA（不再写 `ua.txt`）。
- 启动加 `--deny-permission-prompts`：已做。
- 屏幕尺寸取真实值（P3.4）：已做，有界面模式不传 `--screen-info`，且中转在非无界面模式下短路 `Emulation.setDeviceMetricsOverride`。
- 去掉 `--hide-scrollbars`（P3.5）：已做，有界面与无界面兜底均不再传入。
- 避免常开 `Runtime.enable`（P3.6）：已做，常驻连接、推流与后台标签均不调用 `Runtime.enable`。
- 修正 social skill 的 `--human` 参数解析（P3.7）：已做，包装脚本剥离 `--human` 标志并默认对 `click`/`fill`/`type`/`press`/`hover`/`scroll` 做拟人化 batch 执行，两份 SKILL.md 说法已统一。
- 管道连接替代调试端口：未做。
- 机房 IP 出口（P3.8）：未做（程序无法解决）。

## 待讨论议题（逐项定）

1. 呈现方式：Chrome 用独立窗口，还是嵌进应用面板。—— 已定（D2：不嵌入，独立窗口后台透明运行，按需调到前台）。
2. 远程场景：客户端和服务端不在同一台机器时怎么办。—— 已定（D4、D5、D6、D8：选 R2，Chrome 留在服务端，远程客户端走推流画面）。
3. agent 的控制通道：继续用 agent-browser CLI 连有界面 Chrome，还是常驻 CDP 直连。—— 已定（D9：agent 继续用 `agent-browser` CLI，经服务端本机回环 CDP 中转连接有界面 Chrome；服务端面板与推流改用常驻浏览器级 CDP 直连）。
4. 应用内面板的去留和改版（对应 P1）。—— 已定（D3、D12：本机保留窄栏、去掉自绘收藏栏，远程叠加推流画面与导航栏，远程画面只缩放不改窗口大小）。
5. 抓取元素、截图、标记等现有功能迁移。—— 已定（D10：本机点选调前台后在当前页注入高亮层并推 `cosyee_picked`，远程保留 hover/pick 改为直连 CDP `Runtime.evaluate`，截图与标记保留）。
6. 风控遗留项：P3.2、P3.6、P3.7、P3.8。—— 已处理：P3.2（有界面不覆盖 UA，无界面兜底随 Chrome 版本动态生成）、P3.6（移除 `Runtime.enable`）、P3.7（修复 `--human` 剥离并统一拟人化输入，中转与推流补 `force: 0.5`）均已落地；P3.8（机房 IP 出口）与管道连接替代调试端口未做。
7. 无显示器的主机（例如 Linux 服务器）是否保留无界面模式作为兜底。—— 已定（D6：保留，无 `DISPLAY`/`WAYLAND_DISPLAY` 时自动走 `--headless=new` 兜底，可推流和操作）。
