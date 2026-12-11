---
paths:
  - web/src/core/speech
---

## 概要

- `call.ts`：全双工通话模式全局单例（与 React 解耦，由 `MainApp` 通过 `syncSession` 同步会话快照），拆分 `agent`（`idle`/`working`/`speaking`）与 `user`（`silent`/`talking`/`recognizing`）两维状态；协调麦克风、VAD、流式/整段识别、停止指令（`isStopCommand`）、噪音过滤（`isNoiseText`）与边做边说朗读队列（`player` / `streamPlayer`）。
- `vad.ts`：纯计算能量检测（`Vad`），按每帧 RMS 判断起音与静音断句；支持滞回（维持阈值低于开始阈值）、pre-roll 缓冲与 `strict` 模式（扬声器朗读期间提高开始阈值与持续时长且暂停底噪更新以抗回声）。
- `recorder.ts`：基于 `ScriptProcessorNode` 的麦克风采集（`openMic`、`micSupport`）与有状态 16kHz Int16 重采样分包器（`Pcm16kChunker`，每包 200ms / 3200 样本）。
- `sttStream.ts`：前端流式语音识别客户端（`startSession`），经 `/api/stt/stream` WebSocket 推送 16kHz s16le PCM，接收 `partial` / `definite` / `flushed` / `final` / `fallback`；每句话独立会话，辅以 `buildSttContext` 提取最近对话上下文。

## 关键变更

- 延迟 barge-in 与噪音文字过滤（2026-12-10，通话抗噪）：
  - **原因**：原先朗读中只要 VAD 越过开始阈值就在 `onFrame` 立刻 `stopAllPlayback`，且噪音被识别为「嗯」「啊」、孤立单字或「谢谢观看」等幻听句后仍会经 `deliverRecognizedText` 触发 `send` 从而打断执行。提高 VAD 阈值会漏掉轻声、暂停/恢复播放或 ducking 需改两套播放器，均否决。
  - **做法**：`onFrame` 起音时仅记录 `currentUtteranceBargeIn`，不再立即停播；流式识别在 `ActiveStt` 维护 `bargeInFired`，仅当 `onPartial` / `onDefinite` 出现非噪音文本且 `bargeIn` 为真时触发一次 `stopAllPlayback(true)`；HTTP 兜底路径依赖 `deliverRecognizedText` 仅在非噪音时停播。`isNoiseText` 在 `isStopCommand` 放行后，过滤空串、纯语气词（`嗯恩啊阿哦噢喔呃额唔哼嘿哈呀哎诶欸咦唉嘛呢吧`）、不在白名单（`好对行是不要可没停`）的单汉字、英文填充词（`uh/um/umm/hmm/hm/ah/oh/eh/the/a/i/you/yeah`）及总长 ≤ 20 的常见幻听句；命中时直接丢弃（不发消息、不停播、不中断）。
  - **代价**：真人打断朗读时停播延迟约 0.3–1s（等待首个有效 partial）；朗读继续期间回声靠浏览器 `echoCancellation` 压制，若压制不净可能被识别为有效文字；单字白名单之外的单字回复会被丢弃。
