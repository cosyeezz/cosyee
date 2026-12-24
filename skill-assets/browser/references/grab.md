# 用户抓取的页面元素

用户在面板里打开「抓取」模式点选元素后，消息里会带一段这样的定位文字（用户界面上显示成一个附件标签）：

```text
⟦内置浏览器元素｜<button>｜选择器 `button[aria-label="新建会话"]`｜文字「新建」｜页面 https://example.com/app｜身份 默认（default）⟧
```

各字段：`<标签名>`；`选择器`是在该页面里唯一匹配这个元素的 CSS 选择器（优先 id、data-testid、aria-label 等稳定属性）；`文字`是元素的可见文字（可能截断，已写在选择器里时省略）；`在 iframe 里` / `在 shadow DOM 里` 表示选择器相对那个 iframe 的文档或那个 shadow root；`页面`是抓取时的地址；`身份`括号里是身份 id，操作时用 `--profile <id>`。

收到后：

1. 用同一个身份确认页面还在：`{{W}} --profile <id> get url`，不是那个地址就先 `open` 过去。
2. 用选择器定位：`{{W}} --profile <id> get text '<选择器>'`、`get styles '<选择器>'`、`click '<选择器>'`、`highlight '<选择器>'`，或者 `eval` 里 `document.querySelector('<选择器>')` 查 DOM、计算样式、事件。选择器里有引号，注意 shell 转义。
3. 在 iframe 里：先 `snapshot -i` 找到那个 iframe 的引用，`frame @eN` 进入后再用选择器，完事 `frame main`；在 shadow DOM 里：`eval` 里从宿主元素的 `shadowRoot` 查。
4. 调试前端代码时，用选择器里的 class、id、aria-label 和文字去源码里搜对应的组件。
