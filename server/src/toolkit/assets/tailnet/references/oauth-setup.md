# 配置 Tailscale OAuth 凭据

通过内置浏览器在 Tailscale 后台创建 OAuth 客户端（用于本应用 Tailscale 面板管理设备与签发 Auth Key），并将凭据通过管道直接写回本应用。

内置浏览器统一通过 `{{BROWSER_W}}` 执行（与 `cosyee:browser` 同一包装脚本）。macOS / Linux 用 `python3 -I <脚本>`，Windows 用 `py -3 -I <脚本>`（没有 py 启动器时用 `python -I`，Windows 上的 python3 可能是应用商店占位程序）。

## 目录

- [原则](#原则)
- [步骤](#步骤)
- [兜底](#兜底)

## 原则

- **直接执行**：除了等用户自己登录 Tailscale 后台，其余步骤全部自动完成，不要逐步征求确认。
- **Secret 绝不落地对话**：不要打印、回显或读取 Client Secret 到终端或对话中，只用管道直接交给 `save_cred.py`。
- **不向用户要密码**：登录、扫码、二次验证全部由用户在浏览器面板里完成。

## 步骤

### 1. 查现状（可选）与打开后台

需要确认是否已配置过凭据时，先查摘要（不会输出 Secret）：

```bash
python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/save_cred.py" --status
```

在内置浏览器新开标签页进入凭据设置页（后台域名已从 `login.tailscale.com` 迁到 `console.tailscale.com`）：

```bash
{{BROWSER_W}} tab new https://console.tailscale.com/admin/settings/trust-credentials
```

检查当前地址（`{{BROWSER_W}} get url`）：
- 如果跳转到登录页：告诉用户在右侧浏览器面板（快捷键 `{{BROWSER_KEY}}`）完成登录，登录好后回复即可继续（这是唯一需要等待用户的环节）。
- 如果列表里已有描述为 `Cosyee` 的凭据：旧凭据的 Secret 无法再取回，**直接新建一个**即可（最后可提示用户旧的可自行在后台删除）。

### 2. 检查 ACL 策略中的 `tag:cosyee`

打开策略文件页并读取编辑器内容（编辑器是 CodeMirror 6，内容在 `.cm-content`）：

```bash
{{BROWSER_W}} open https://console.tailscale.com/admin/acls/file
{{BROWSER_W}} eval 'document.querySelector(".cm-content")?.innerText ?? ""'
```

检查未注释的 `"tagOwners"` 中是否已声明 `"tag:cosyee"`。如果已声明，直接跳到第 3 步。CodeMirror 只渲染可视区附近的行，策略文件很长时读到的内容可能不全，搜不到再滚动编辑器后重读。

如果未声明，需要插入配置：
- **情况 A（已有未注释的 `"tagOwners": {` 块）**：在 `"tagOwners": {` 所在行末尾插入 `\n\t\t"tag:cosyee": ["autogroup:admin"],`。
- **情况 B（没有未注释的 `tagOwners` 块）**：在注释示例块（`// "tagOwners": {` … `// },`）的结束行 `// },` 末尾插入 `\n\t"tagOwners": {\n\t\t"tag:cosyee": ["autogroup:admin"],\n\t},`。

**注意**：不要用 `type` 逐字输入（CodeMirror 6 的自动补全括号会打乱格式）。必须用 `eval --stdin` 将选区放到目标 `.cm-line` 末尾，再派发合成的 `ClipboardEvent('paste')`：

```bash
{{BROWSER_W}} eval --stdin <<'EOF'
(async () => {
  const lines = [...document.querySelectorAll('.cm-content .cm-line')];
  // 情况 A：优先找未注释的 "tagOwners": {
  let idx = lines.findIndex((l) => /^\s*"tagOwners"\s*:\s*\{/.test(l.textContent));
  let target = null;
  let insertText = '';
  if (idx >= 0) {
    target = lines[idx];
    insertText = '\n\t\t"tag:cosyee": ["autogroup:admin"],';
  } else {
    // 情况 B：找注释掉的示例块末尾（可根据实际锚点行调整匹配文字）
    const anchor = lines.findIndex((l) => l.textContent.includes('"tag:example": ["autogroup:admin"]'));
    if (anchor < 0) return 'no anchor';
    const next = lines[anchor + 1];
    if (!next || !next.textContent.trim().startsWith('// },')) {
      return 'unexpected: ' + (next ? next.textContent : 'eof');
    }
    idx = anchor + 1;
    target = next;
    insertText = '\n\t"tagOwners": {\n\t\t"tag:cosyee": ["autogroup:admin"],\n\t},';
  }
  const content = document.querySelector('.cm-content');
  content.focus();
  const r = document.createRange();
  r.selectNodeContents(target);
  r.collapse(false);
  const s = getSelection();
  s.removeAllRanges();
  s.addRange(r);
  await new Promise((res) => setTimeout(res, 200));
  const dt = new DataTransfer();
  dt.setData('text/plain', insertText);
  content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  await new Promise((res) => setTimeout(res, 300));
  return [...document.querySelectorAll('.cm-content .cm-line')]
    .slice(Math.max(0, idx - 2), idx + 8)
    .map((l) => l.textContent)
    .join('\n');
})()
EOF
```

确认返回的上下文行格式正确、逗号与括号无误后，用 `snapshot -i` 找到 **Save** 按钮点击，等待页面出现 `"Saved"` 且 **Save** 按钮变为 disabled。若保存报错，读取页面报错信息修正后再保存。

### 3. 创建 OAuth 凭据

打开新建页面，全程用 `{{BROWSER_W}} snapshot -i` 获取元素引用（若界面文案微调，按语义适配）：

```bash
{{BROWSER_W}} open https://console.tailscale.com/admin/settings/trust-credentials/add
{{BROWSER_W}} snapshot -i
```

按顺序操作：
1. 确认单选 **"OAuth"** 已选中（默认已选）。
2. 在文本框 **"Description (optional)"** 填入 `Cosyee`，点击 **Continue**。
3. 权限页：
   - 展开 **"Devices"** 与 **"Keys"** 两个折叠按钮；
   - 勾选 Devices 下 **"Core"** 的 **Write** 复选框（Read 会自动勾上）；
   - 勾选 Keys 下 **"Auth Keys"** 的 **Write** 复选框（Read 会自动勾上）；
   - 再找到 **"Policy File"**（scope 名 `policy_file`，按 `snapshot -i` 实际所在分组展开）勾选 **Write**：网络页「开启中继」靠它自动写入对端中继授权；找不到就跳过，不影响其余功能（届时网络页会给出可复制的授权规则）。
4. 勾选后，两个权限下方会**各自**出现一个 `"Add tags"` combobox：
   - **分别**点击各自的 **"toggle menu"** 按钮，选择 option **`tag:cosyee`**（两处各选一次）；
   - 再次 `snapshot -i`，确认两处都出现了 **`Remove tag:cosyee`** 按钮。
5. 点击 **"Generate credential"**。

### 4. 管道写回本应用（先保存，再关弹窗）

生成后会弹出标题为 **"Credential created"** 的对话框，里面有两个 `<code>`（Client ID 与 `tskey-client-…`）。直接通过管道写回本应用，**不要打印 Secret**：

```bash
{{BROWSER_W}} eval '(()=>{const c=[...document.querySelectorAll("code")].map(e=>e.textContent.trim());return JSON.stringify({clientId:c.find(t=>!t.startsWith("tskey-")),clientSecret:c.find(t=>t.startsWith("tskey-client-")),tags:["tag:cosyee"]})})()' 2>/dev/null | python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/save_cred.py"
```


`save_cred.py` 会保存凭据并自动验证拉取设备列表与签发 60 秒临时 Auth Key，只输出脱敏结果（`clientIdHint`、`tags`、`verify`）。

**确认保存成功后再点击对话框的 "Done" 关闭**——关掉后 Secret 就无法再取回。

### 5. 汇报结果与排错

根据 `save_cred.py` 输出向用户汇报：
- 已保存的 `clientIdHint`、默认标签 `tags`；
- 设备列表验证结果（`verify.devices.count` 台设备）与 Auth Key / 标签验证结果（`verify.authKey.ok`）；
- 若存在旧的 `Cosyee` 凭据，顺带提醒可在后台按需删除；
- 提示用户回到 Tailscale 面板（已打开的面板会自动刷新）。

验证失败时按 `verify.*.error` 提示修复：
- **缺 `devices:core` 或 `auth_keys` 权限**：回 Tailscale 后台编辑该 OAuth 凭据补勾对应 Write 权限（或重建凭据）。
- **Tag 未在 `tagOwners` 声明**：回到第 2 步把 `"tag:cosyee"` 加进 ACL 的 `tagOwners` 并保存，再重新验证。

## 兜底

- **账号不是 Owner / Admin**：Tailscale 不允许非管理员授予 `devices:core`，直接告知用户需要 Owner 或 Admin 账号操作。
- **后台界面大改无法自动完成**：把手动步骤（ACL 加 `tag:cosyee` → 建 OAuth 客户端勾 `Devices: Core (Write)` 与 `Keys: Auth Keys (Write)`（可选再勾 `Policy File (Write)`）并绑定 `tag:cosyee` → 复制 Client ID / Secret 到本应用 Tailscale 面板「填入 OAuth 客户端」）清晰告知用户手动完成。
