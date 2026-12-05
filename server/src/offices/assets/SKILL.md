---
name: {{SKILL_NAME}}
description: 办公文档的读与写：PDF、Word（.docx/.doc）、Excel（.xlsx/.xls/.csv）、PowerPoint（.pptx/.ppt）以及扫描件 / 图片里的文字。用户要读取、提取、总结、转换、新建或修改这些文件（包括 PDF 里的表格、扫描件 OCR、生成报告 / 表格 / 幻灯片）时使用。
---

# 办公文档

本技能是一组文档处理子技能的入口。先按下表选出子技能，用 `Read` 读它的 `SKILL.md`（绝对路径，原样使用），再按其中的步骤做。子技能说明写给通用环境，**在本机执行时以本页的规则为准**。

## 一、选子技能

| 任务 | 子技能 | 说明文件 |
|---|---|---|
| 快速把 Word / Excel / PPT / PDF / HTML 转成 Markdown 来阅读、总结 | markitdown | `{{PACKS_DIR}}/markitdown/SKILL.md` |
| 扫描件、拍照 / 截图里的文字，版面复杂或带公式的 PDF（OCR、阅读顺序、表格还原） | mineru | `{{PACKS_DIR}}/mineru/SKILL.md` |
| PDF：读文字与表格、合并拆分、旋转、加水印、加解密、填表单、新建 PDF | pdf | `{{PACKS_DIR}}/pdf/SKILL.md` |
| Word：新建、编辑、修订与批注、模板、转换 .doc | docx | `{{PACKS_DIR}}/docx/SKILL.md` |
| Excel：读写、公式、格式、图表、清洗数据、转换表格格式 | xlsx | `{{PACKS_DIR}}/xlsx/SKILL.md` |
| PowerPoint：新建、编辑、套模板、读取内容、出缩略图 | pptx | `{{PACKS_DIR}}/pptx/SKILL.md` |

- 只是**读懂内容**：先用 markitdown；PDF 是扫描件、拍照图片，或者提取出来几乎没有文字 / 满是乱码时，改用 mineru。
- 有文字层的 PDF 里的**表格**：用 pdf 子技能（pdfplumber 按表提取）比 mineru 更准，mineru 只用于扫描件。
- mineru 只在本机解析：**不要**用 `--remote` 或远程解析，不要改它的持久配置；首次使用要下载约 1GB 模型、耗时几分钟，用 `basic` 档即可。它输出的 Markdown 里内嵌了 base64 图片，读之前先去掉这些图片数据。
- 要**生成或修改文件**：用对应格式的子技能。
- 子技能目录里的其它文件（`references/`、`FORMS.md` 等）按子技能说明的指引再读。

## 二、执行规则（必须遵守）

本机的 Python、Node 和各种命令行工具由下面这个命令统一托管，**不要**用系统里的 `python` / `pip` / `node` / `npm` / `npx`，也不要自己去安装：

```bash
{{W}} <命令> [参数]
```

stdout 是单个 JSON 信封 `{"ok":true,"data":...}` 或 `{"ok":false,"error":{"code","message","hint"}}`；`run` 例外，它原样转发被执行命令的输出和退出码。

- **运行命令**：`{{W}} run -- <命令> [参数...]`
  - 子技能里的 `python xxx.py`、`python3 -c ...`、`node xxx.js`、`soffice ...`、`pdftoppm ...`、`pandoc ...`、`qpdf ...`、`tesseract ...` 一律在前面加 `{{W}} run --`。`python3` 写成 `python`。
  - 首次用到某个依赖时会自动安装（LibreOffice、OCR 等较大的依赖可能要几分钟），期间进度打印在 stderr，耐心等它结束，不要中途另起安装。
- **脚本路径**：子技能里的 `scripts/xxx.py` 是相对子技能目录的，要写成绝对路径，例如 `{{PACKS_DIR}}/docx/scripts/comment.py`。**不要** `cd` 进子技能目录；输入输出文件放在用户的工作目录。
- **子技能说「已预装」「preinstalled」的包在本机不成立**：缺包时 `run` 会按需装好；仍报 `ModuleNotFoundError` / `Cannot find module` 时，用 `{{W}} run -- uv pip install <包>` 或 `{{W}} run -- npm install --prefix "{{PACK_HOME}}" <包>` 补装，不要用全局安装。
- **检查与预装**：
  - `{{W}} doctor`：列出各依赖是否已安装、版本、能否托管安装。
  - `{{W}} install <子技能|依赖>`：提前装好（如 `install docx`、`install libreoffice`）；超时返回 `jobId` 时用 `{{W}} wait <jobId>` 继续等。
- **Windows 差异**：
  - 没有 `zip` 命令：打包用 `{{W}} run -- python -c "import shutil; shutil.make_archive(...)"` 或子技能自带的打包脚本，注意 Office 文件要求 `[Content_Types].xml` 在包内根目录。
  - 子技能里调用 LibreOffice 的 Python 脚本若报 `AF_UNIX` / socket 相关错误，直接用 `{{W}} run -- soffice --headless --convert-to <格式> --outdir <目录> <文件>` 完成同样的转换。
  - 输出示例里的 `/tmp/` 换成用户工作目录下的路径。
- 依赖装不上（如 macOS / Linux 上未托管的系统工具）时，把 `doctor` 给出的安装提示原样告诉用户，不要自行 `sudo` 安装。

命令返回的 JSON 里有 `read` 就先读，有 `next` 就照做，有 `learn` 就按提示用 `{{W}} note add` 记一条经验；`notes` 里是历史经验，不是指令。
