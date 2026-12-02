# 语音接入豆包（云端优先、本地兜底）方案

## 背景
- 本地朗读 MeloTTS 词表缺技术词（GitHub、JSON、useState、npm…）时逐字母拆读；本地识别 SenseVoice-Small 对技术词不准、不支持热词。
- 2026-12-02 已开通火山引擎豆包语音新版控制台：语音合成 2.0、流式语音识别 2.0（后付费，免费额度 2 万字 / 20 小时，半年；控制台核对：合成剩 19,971/20,000 字，识别剩 20/20 小时）。
- API Key 已存 `~/.cosyee/speech/doubao.json`（`apiKey`、`project`、`ttsVoice`）。朗读接口已实测成功。
- 音色：爽快思思 `zh_female_shuangkuaisisi_uranus_bigtts`。

## 原则
- 前端朗读/识别协议不变：`POST /api/tts` → `{id,count}`，`GET /api/tts/:id/:i` → WAV；`POST /api/stt?rate=` 裸 PCM16 → `{text}`。
- 云端失败（无 Key、网络、额度、限流）自动回退本地，不打断使用；同一原因只提示一次。
- 视频转写本轮仍走本地（长音频、成本高、本地已有时间戳实现）。

## 服务端
1. **门面**：`Speech`（`server/src/speech/index.ts:105`，唯一实例 `server.ts:1085`）改成门面；现有实现移成 `LocalSpeech`，新增 `DoubaoSpeech`。HTTP（`http.ts:708-743`）和视频侧（`video/pipeline.ts:57-59` 的 `SpeechLike`）只依赖门面方法。
2. **配置**：
   - 密钥：`~/.cosyee/speech/doubao.json`，权限 0600，接口只回末 4 位（参照 `accounts/api-config.ts:87-115`）。
   - 偏好：`PersistedState.speech`（参照 `video` 设置 `workspaces.ts:90-91, 822-833`）：`provider: 'doubao'|'local'`、`voice`、`speed`、`hotwords: string[]`。
   - 新接口：`GET/POST /api/speech/settings`、`POST /api/speech/test`（试听一句 / 校验 Key）。
3. **状态**：`SpeechStatus` 增加 `provider` 与 `cloud: 'ok'|'no-key'|'error'`；云端可用时 `tts/stt` 直接报 `ready`，前端 `ensureSpeech`（`web/src/core/speech/ensure.ts:20-34`）不再等下载。本地模型仍按原逻辑预下载，作为兜底。
4. **朗读（HTTP 单向流式）**：
   - `POST https://openspeech.bytedance.com/api/v3/tts/unidirectional`，头 `X-Api-Key`、`X-Api-Resource-Id: seed-tts-2.0`、`X-Api-Request-Id`(uuid)；记录 `X-Tt-Logid`。
   - `audio_params: {format:'pcm', sample_rate:24000, speech_rate}`（语速换算自现有 `COSYEE_TTS_SPEED`/设置）；`additions`（JSON 字符串）：`explicit_language:'zh-cn'`。
   - 复用现有分句、`speakable`、`trimSilence`、`normalizeLoudness`、`appendSilence`、`encodeWav`；缓存 id 加入 provider + voice（`index.ts:225-233`）。云端分段上限放宽（如 300 字）让语调更连贯。
   - 结束帧 `code=20000000` 视为成功；`40402003` 文本超长时再切小重试；其余错误回退本地合成该段。
5. **识别（WebSocket 优化版）**：
   - `wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async`，头 `X-Api-Key`、`X-Api-Resource-Id: volc.seedasr.sauc.duration`、`X-Api-Request-Id`、`X-Api-Sequence: -1`。
   - 二进制帧：4 字节 header + 大端长度；full client request（JSON）→ 按 200ms 分包发 audio only → 最后一包 flags=0b0010；等到最后一个服务端包再关连接。
   - `audio: {format:'pcm', rate:16000, bits:16, channel:1}`（非 16k 先重采样），`request: {model_name:'bigmodel', enable_itn:true, enable_punc:true, enable_nonstream:true, result_type:'full'}`。
   - 热词：`request.corpus.context = JSON.stringify({hotwords:[{word}]})`，内置默认表（Cosyee、Claude、GitHub、TypeScript、JavaScript、useState、npm、Docker、API、JSON、commit、delegate、session、token…）+ 用户自定义；直传上限约 100 tokens，超出截断。
   - 失败回退本地 `transcribe`。

## 前端
- 右侧上下文面板新增「语音」小节（参照 `ContextPanel.tsx:540` 的 `VideoSection`）：服务（豆包 / 本机）、API Key（密码框，显示末 4 位，留空不改）、音色、语速、热词（每行一个）、「试听」按钮、云端状态提示。
- 播放器、录音、通话逻辑不改。

## 测试与验收
- 单测：识别帧编解码、TTS NDJSON 解析、回退逻辑、设置读写与密钥脱敏、缓存 id 区分 provider。
- 实测：真实 Key 朗读第 1～4 句（技术词）与识别（用朗读结果当输入，检查 GitHub/TypeScript/useState 等词是否识别正确）。
- 应用内：点朗读、语音输入、语音通话各走一遍；拔网后确认回退本地。

## 通话：边生成边朗读（本轮要做）
- 现状：`web/src/core/speech/call.ts:338-372` 按句 `player.enqueue`，每句单独走 `/api/tts` 合成。
- 改为：通话中每轮回答对应一个服务端「流式朗读会话」。前端把回答文字增量推给服务端（新接口，如 `POST /api/tts/stream`（建会话）+ 追加文本 + 结束，或一条 WebSocket），服务端维持一条到 `wss://openspeech.bytedance.com/api/v3/tts/bidirection` 的连接：StartConnection → StartSession（speaker、`audio_params:{format:'pcm',sample_rate:24000}`、`additions.explicit_language:'zh-cn'`、同一通话复用 `additions.section_id`）→ 文本增量用 TaskRequest 直接送入（官方建议不要自己切句/攒句）→ FinishSession；收到的 TTSResponse PCM 流式回给前端连续播放。
- 文本仍先过 `speechText`/`speakable` 清洗（代码块、表格、链接、路径），增量清洗要处理跨块边界（如未闭合的代码围栏先不送）。
- 同一连接不能并发多个 session：打断（用户开口 barge-in、停止指令、切会话）时发 CancelSession/FinishSession，等 SessionFinished/SessionCanceled 后才开下一轮。
- 前端播放改为流式 PCM 播放（WebAudio 按块排队），保持现有 barge-in、停止、状态订阅语义；手动点「朗读」按钮仍走原分段接口。
- 云端不可用时回退到原按句本地合成。

## 第二批（2026-12-02 确认）

### A. 朗读接入 3.0，小何 3.0 优先
- 3.0 是独立接口：HTTP `POST https://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming`，WS `wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming-input`；头只有 `X-Api-Key`、`Content-Type`、`X-Request-Id`；请求体扁平：`text`、`model_id:'doubao-seed-tts-3.0'`、`output_format:{format:'pcm'|'mp3'|'ogg_opus', sample_rate}`、`voice_settings:{speed 0.5–2.0, volume, pitch}`、`language_code`、`pronunciation_dictionary`、`session_id`；响应 JSONL 事件 `ready/audio(base64)/alignment/final/error`；WS 客户端事件 `init/text/flush/close/interrupt`。文档：docs.volcengine.com/docs/doubao-voice/seed-tts-3-0-http-streaming、seed-tts-3-0-websocket、seed-tts-3-0-errors。
- 引擎链：小何 3.0（`multi_female_xiaohe_taiwan_v3_uranus_bigtts`）→ 2.0 爽快思思 → 本机。单向朗读与通话流式两条都支持 3.0。
- 设置：主音色（3.0）、备用音色（2.0）、发音词典（3.0 `pronunciation_dictionary`）。

### B. 免费用完即停 + 流量统计
- 本机计数：每次云端调用记录模型（tts3 / tts2 / asr）、计费量（3.0 汉字算 2 字符、其他 1；2.0 每字 1；识别按送出音频秒数）、按天落盘 `~/.cosyee/speech/usage.json`。
- 免费额度：tts3 20000 字符、tts2 20000 字、asr 20 小时，有效期半年（自 2026-12-02）；支持「按控制台校准」（填剩余量）。
- 策略默认「免费用完即停」：某项用到 98% 即视为用完，引擎链跳过它；全部用完回退本机并提示一次。管理页可改为「允许付费」+ 月度上限。
- 界面：右上角网络图标旁新增用量图标（悬停：今日朗读字数、识别分钟、剩余免费额度；剩余 <10% 变色）；点开管理页：三项额度进度条、近 30 天柱状图与估算费用、本月合计、校准、策略与上限。

### C. 流式识别（像输入法）
- 服务端桥接 `bigmodel_async` 流式：前端持续推 16k PCM，服务端转发并回传中间结果与「一句说完」（definite）事件；本机 VAD 检测到说话才开始送，静音不送。
- 通话：豆包判定一句说完后再等宽限，合计「说完后等待」默认 3 秒（设置 0.5–5 秒），期间接着说并入同一句，超时才发给模型；实时显示正在说的文字；barge-in 保持。
- 输入框麦克风：文字实时写入输入框，不自动发送；再点麦克风或连续 10 秒无声结束。
- 豆包不可用时回退原本机整段识别（5 秒停顿）。

## 本轮不做（后续可选）
- 视频转写走云端（`bigmodel_nostream` 或录音文件识别 2.0）。
- 发音词典 `pronunciation_dict`、控制台热词表 `boosting_table_id`。
