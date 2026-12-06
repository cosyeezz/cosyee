---
paths:
  - server/src/speech
  - shared/src/speechVoices.ts
  - shared/src/protocol.ts
  - web/src/ui/speech
  - server/scripts
---

## 概要

- 入口：`Speech` 门面（index.ts:148）统一朗读/识别；路由 `/api/tts`、`/api/speech/settings|usage`（http.ts:958-988），设置页为右栏「语音」`SpeechSection`（ContextPanel.tsx:639），用量弹窗 `SpeechUsagePanel`。
- 配置：`DEFAULT_SPEECH_SETTINGS`（protocol.ts:2157）含 provider/voice3/voice/speed/hotwords/pronunciation/billing/monthlyCapYuan，经 workspaces.ts 持久化；密钥在 ~/.cosyee/speech/doubao.json（config.ts:40）。
- 3.0：`Doubao3Speech`（doubao3.ts:257）走 /api/v3/text-to-speech/{voice}/streaming，model_id=doubao-seed-tts-3.0，仅带 X-Api-Key+X-Request-Id；解析 JSONL ready/audio/final，双向版为 `Doubao3BidiTtsClient`。
- 2.0：`DoubaoSpeech.synthesizePcm`（doubao.ts:306）走 openspeech /unidirectional，X-Api-Resource-Id=seed-tts-2.0，NDJSON 结束帧 code=20000000。
- 引擎链：`resolveTtsEngine`（index.ts:200）与 `synthesizeSegment`（index.ts:450）按 3.0→2.0→本机回退，单段失败即降级。
- 额度：`SpeechUsageStore`（usage.ts:160）按天落盘 usage.json；`countTts3Chars` 汉字计 2、`countTts2Chars` 每字 1、识别记秒；默认 `billing=free-only`，到免费额度 98% 停用该引擎（usage.ts:24-31,283），`allow-paid` 才按单价累计到月度上限；`calibrate` 按控制台剩余量校准。
- 本地：`LocalSpeech`（local.ts:85）sherpa-onnx MeloTTS/SenseVoice，无 Key、断网、额度停用时兜底。

## 关键变更

- 选型（f32f998，用户 2026-12-02 试听后定）：3.0「小何」为主、2.0「爽快思思」备用；3.0 为独立接口，不能换 2.0 资源 ID；本机 MeloTTS 会逐字母读英文技术词，故云端优先、本地仅作兜底。豆包免费额度用尽后不报错、直接后付费，所以只能靠本机计数提前停用。
- 已否决音色（2.0，用户试听不喜欢）：温暖阿虎、邻家女孩、少年梓辛、渊博小叔、阳光青年；换音色前先看这里。
