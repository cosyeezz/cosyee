---
paths:
  - server/src/speech
  - shared/src/speechVoices.ts
  - shared/src/protocol.ts
  - web/src/ui/speech
  - server/scripts
---

## 概要

- 入口：`Speech` 门面（index.ts:159）统一朗读/识别；路由 `POST /api/tts`、`GET /api/tts/:id/:i`（http.ts:1255-1274，按魔数 RIFF 判 `audio/wav` 或 `audio/mpeg`，回退音频 `no-store`）、`/api/speech/settings|usage`，设置页为右栏「语音」`SpeechSection`（ContextPanel.tsx:639），用量弹窗 `SpeechUsagePanel`。
- 配置：`DEFAULT_SPEECH_SETTINGS`（protocol.ts:2384）含 provider/edgeEnabled/edgeVoice/voice3/voice/speed/hotwords/pronunciation/billing/monthlyCapYuan，经 workspaces.ts 持久化；密钥在 ~/.cosyee/speech/doubao.json（config.ts:40）。
- Edge：`EdgeSpeech`（edge.ts:586）走微软 Edge「大声朗读」非官方免费 WSS 接口（`Sec-MS-GEC` v2 令牌 + 403 `Date` 头时钟偏差自动校正重试），固定输出 `audio-24khz-48kbitrate-mono-mp3`（MP3）；发音词典以文本替换生效；无需密钥、不计费、不计入豆包用量也不受豆包额度停用影响；全局串行排队（正式请求优先于预取），10 秒无进展（或总时长 30 秒）算超时并同段重试 1 次，连续 2 段失败后熔断 2 分钟并 `warnOnce` 提示。
- 3.0：`Doubao3Speech`（doubao3.ts:257）走 /api/v3/text-to-speech/{voice}/streaming，model_id=doubao-seed-tts-3.0，仅带 X-Api-Key+X-Request-Id；解析 JSONL ready/audio/final，双向版为 `Doubao3BidiTtsClient`。
- 2.0：`DoubaoSpeech.synthesizePcm`（doubao.ts:306）走 openspeech /unidirectional，X-Api-Resource-Id=seed-tts-2.0，NDJSON 结束帧 code=20000000。
- 引擎链：`resolveTtsEngine` 与 `synthesizeSegment` 按 Edge（`edgeEnabled` 且未熔断）→ 豆包 3.0 → 豆包 2.0 → 本机顺序回退；Edge 预取失败直接丢弃（不回退、不缓存、不计失败次数），正式请求撞上进行中的预取会等待并提升优先级；Edge 回退得到的音频不长期缓存（`ttsCacheable` 返回 false、HTTP `no-store`，下次 `ttsPrepare` 清掉服务端缓存与标记）；Edge 可用时 `status()` 返回 `tts.phase='ready'`、`engine='edge'` 且隐藏豆包额度耗尽提示。
- 额度：`SpeechUsageStore`（usage.ts:160）按天落盘 usage.json；`countTts3Chars` 汉字计 2、`countTts2Chars` 每字 1、识别记秒；默认 `billing=free-only`，到免费额度 98% 停用对应豆包引擎（usage.ts:24-31,283），`allow-paid` 才按单价累计到月度上限；`calibrate` 按控制台剩余量校准；Edge 不计入额度。
- 本地：`LocalSpeech`（local.ts:85）sherpa-onnx MeloTTS/SenseVoice，无 Key、断网、Edge 熔断且豆包不可用时兜底。

## 关键变更

- Edge 朗读容错（2026-12-11）：2026-12-11 实测串行 10 段超时 2 段、两段并发 10 段超时 4 段，全部是超时，没有 403 或连接错误。改为全局串行排队（正式请求优先于预取）、超时同段重试 1 次、连续 2 段失败才停用 2 分钟；预取失败直接丢弃，避免提前缓存本机音频；回退音频不长期缓存（服务端下次朗读清掉，HTTP 返回 `no-store`），避免 Edge 恢复后重听仍播放旧的本机声音。超时按「10 秒无进展」而不是总时长：实测超时的请求卡在建立连接、一帧未收，而正常长句总耗时可达 13 秒（30 次里 3 次超过 10 秒），按总时长会误杀。
- Edge 接入与音色选型（用户 2026-12-10 试听后定）：豆包免费额度耗尽后停用，接入微软 Edge 免费接口作为首选引擎，选定 `zh-CN-XiaoxiaoNeural`（晓晓，女声）；Azure 官方 Speech F0 因账号无资格开通免费试用而暂缓。Edge 服务端仅接受 `audio-24khz-48kbitrate-mono-mp3`（请求 PCM/RIFF 会以 close code 1007 拒绝），因此 `/api/tts/:id/:i` 与试听按实际格式输出 MP3/WAV。
- 豆包选型（f32f998，用户 2026-12-02 试听后定）：3.0「小何」为主、2.0「爽快思思」备用；3.0 为独立接口，不能换 2.0 资源 ID；本机 MeloTTS 会逐字母读英文技术词，故云端优先、本地仅作兜底。豆包免费额度用尽后不报错、直接后付费，所以只能靠本机计数提前停用。
- 已否决音色（2.0，用户试听不喜欢）：温暖阿虎、邻家女孩、少年梓辛、渊博小叔、阳光青年；换音色前先看这里。
