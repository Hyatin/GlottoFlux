# Phase II-4 规范 · 原声识别、分块任务、转写校订与内容制作工作区

- 状态：II-4.0–4.4 可执行范围实现（2027-01-01）；ADR-033；证据见 `docs/evidence/asr/` 与 `docs/evidence/PHASE_II_4.md`。
- 上游：[原声音频来源](PHASE_II_3_SPECIFICATION.md)、[R2 契约](PHASE_II_3_R2_CONTRACT.md)、[AI 服务中心](PHASE_II_1B_SPECIFICATION.md)、[ADR-026](adr/0026-ai-service-center.md)、[ADR-027](adr/0027-unified-service-executor.md)、[ADR-028](adr/0028-executor-idempotency-and-cost.md)、[ADR-033](adr/0033-original-audio-asr-transcription.md)。

## 1. 边界与数据流

```
不可变 AudioAsset + MediaRange
  → 有界识别窗口/分块（引用资产范围；WAV PCM 字节切片或受限压缩解码 → 16k 单声道 PCM16 临时输入）
  → ServiceExecutor → 四类环境适配器（browser_local / user_local_service / authorized_provider_direct / platform_managed 预留）
  → 原始 ASR 片段（时间标记 asr_inferred / segment 粒度）
  → 合并去重（裁剪重叠核心范围、去重边界重复）
  → TranscriptDocument（originalSegments 不可变 + 可校订 segments + provenance + 媒体锚点）
  → 展示字幕/转写校订（人工确认时间/人工修订独立）
  → 未来翻译/TTS 依赖（本阶段不执行，需独立授权与可信对齐）
```

严格分离：原始音源≠识别输入窗口≠原始 ASR 结果≠校订转写≠展示字幕≠人工确认时间≠ASR 推测时间≠可信媒体切片≠可信语义对齐。ASR 与字幕时间 `trustedAlignment=false`、`eligibleForSemanticProgress=false`。

## 2. 四类执行环境与适配器

| 环境 | 连接/服务 | 本阶段适配 | 数据流向 | 本地模式 |
|---|---|---|---|---|
| browser_local | browser_builtin / 浏览器原生 | `createBrowserNativeAdapter` 检测 Translator/SpeechRecognition；SpeechRecognition 未声明本地视为 remote_or_unknown，不自动使用；执行明确 PENDING_INTEGRATION/UNSUPPORTED | 设备/浏览器 | 仅确认本地允许；否则阻止 |
| user_local_service | local / `glottoflux-local-asr`（loopback only） | `createLocalAsrServiceAdapter`：GET `/health`、POST `/transcribe` JSON base64 WAV；校验 loopback、无凭据；隔离测试助手包装官方 whisper.cpp CLI | 本机回环，无第三方 | 允许 |
| authorized_provider_direct | client_direct/byok/self_hosted/official_free_tier | OpenAI 兼容适配器扩展 `/audio/transcriptions` multipart（model/file/language/response_format=verbose_json），经执行器同意/凭据/费用守卫；隔离本地 HTTP 模拟验证，不调用真实供应商 | 仅授权后发送到选定外部服务 | 阻止 |
| platform_managed | official_hosted | 仅兼容类型与目录占位，未建设集中推理后台 | 未实现 | 阻止/不可用 |

服务目录新增 `glottoflux-local-asr`（providerId/connection/local，免费，loopback endpoint，模型 `whisper-tiny`），OpenAI-compatible 与 browser-native 支持 `asr` 能力；服务选择/模型/语言/费用/健康走统一服务中心和 `ServiceExecutor`。错误映射：授权/凭据问题 → `waiting_authorization`，费用/预算问题 → `waiting_budget`，限流/超时/网络 → `waiting_external`，其他失败按窗口 `failed` 可重试；任何错误都不自动切换供应商。

## 3. 分块与任务状态机

- 选择：`whole_book`、`chapters`、`current_chapter`、`range`、`missing_only`、`failed_only`。
- 窗口：`maxChunkMs`（默认 60s，500ms–1,800,000ms）、`overlapMs`（≤ maxChunk/2）、可选 `contextMs`（≤15s）、任务窗口硬上限 100,000；`chunkFingerprint` 由资产/版本/窗口/重叠/上下文决定，`reuseKey` 另含语言与服务/模型/环境绑定。
- 核心范围：首块 `core=[windowStart,windowEnd)`；后续 `coreStart = max(prevCoreEnd, windowStart+overlap)`，`coreEnd=windowEnd`；输出裁剪到核心范围并去除重叠/相邻重复文本。
- 合并：按资产与媒体起点排序；块结果片段时间相对块输入，合并加 `mediaStartMs`；无分段但含文本时以整块核心范围为一段（segment 粒度，不伪造单词时间）。
- 状态：`queued/processing/paused/cancelled/partially_complete/complete/failed` + `waiting_external/waiting_authorization/waiting_budget/waiting_review`；任务持久化仅保存有界窗口状态/结果与当前服务绑定，不保存每 tick 流水。
- 操作：开始/暂停/继续/取消/重试失败窗口/重试单窗口/切换服务（已完成保留，仅未完成窗口更新 reuseKey）/输入范围局部失效（重叠窗口重置 pending）/中断恢复（processing 窗口回 pending，已完成不重复调用）/缓存复用（相同 reuseKey 直接 done，attempts=0）。
- 解码回收：WAV PCM 支持 8/16/24/32 位 PCM/32 位 float 直接按范围字节切片并重采样 16k 单声道，不整本解码；压缩音频仅当文件 ≤16MiB 且时长 ≤15min 允许 `OfflineAudioContext` 有界解码，超限明确 `AUDIO_DECODE_LIMIT`；临时 WAV 只存在于单次调用内存，助手临时文件在任务 finally 清理。

## 4. 转写文档与校订

字段见 `packages/contracts/src/asr.ts`：`TranscriptDocument{originalSegments,segments,undoStack≤20,trustedAlignment:false,eligibleForSemanticProgress:false}`；`TranscriptSegment{text,media[多锚点],source,provenance,timingTrust,timingGranularity,reviewStatus,userConfirmed,manualEdit}`。操作：`editTranscriptSegmentText`、`confirmTranscriptSegment`、`markTranscriptSegmentNeedsReview`、`splitTranscriptSegment`（无人工切点共享原锚点 `shared`；有人工切点才分割时间 `manual_confirmed`）、`mergeTranscriptSegments`（锚点并集、去重、多对多）、`adjustTranscriptSegmentTiming`（`manual_confirmed`/`manual`）、`undoTranscriptEdit`、`restoreOriginalTranscript`、`compareTranscriptCandidate`/`applyReRecognizedTranscript`（只替换范围内未确认且非人工修订/非确认/非原始字幕片段；保留已确认/人工/字幕来源；`compare_only` 不改文档；`keep_existing` 不应用）。

字幕复用：`createTranscriptFromSubtitle` 将既有 `SubtitleTrack.cues+offsetMs` 转为 `subtitle_import` / `subtitle_timing` / `cue` 粒度，保留已确认 cue 的 userConfirmed，重叠仅显示，绝不建立可信语义对齐。

## 5. 工作区要求（音频播放器内）

- 始终在既有 `.awPlayer` 中渲染，不新增第二音频宿主；点击片段文本或「听原声」复用 `seekToMediaMs` 并设置片段停止点，在 `ontimeupdate` 到达片段末端停止并持久化媒体进度；提供暂停、重复本句、上一句/下一句控制；不推进故事游标/学习统计。
- 主流程：选择范围→选择服务/语言→查看处理位置、数据流向、模型、预计用量/费用→外部服务勾选明确授权→开始→查看窗口进度/状态→暂停/取消/继续→打开转写→点句听原声→编辑/确认/拆分/合并/调时间/撤销/恢复→刷新/重启恢复。
- 费用：免费/免费额度可用；metered/unknown 在界面显示并阻止自动调用（不传付费授权）；完全本地模式阻止外部供应商；平台托管明确未建设；浏览器原生不支持/远端未声明本地时明确降级，不静默走远端。
- 隐私：私人标记不外发、不入账户 API/SQLite/sync/outbox/localStorage 元数据/控制台日志；转写与任务存于 `GlottoFlux.asr.<owner>`，账户删除擦除。
