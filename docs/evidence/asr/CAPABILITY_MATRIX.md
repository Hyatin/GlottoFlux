# ASR 适配器能力矩阵（Phase II-4.2）

| 适配器 / 服务 | 执行环境 | 连接 | 本轮实现 | 语言 | 输入 | 时间 | 凭据/授权 | 真实状态与边界 |
|---|---|---|---|---|---|---|---|---|
| 本机 ASR 服务 `glottoflux-local-asr` | `user_local_service` | `local` loopback only | GET `/health` 协议探测（JSON ok/engine/capabilities/models）；POST `/transcribe` JSON base64 WAV + language/duration；客户端 MP3 帧切片有界提取（II-4B.1） | en / zh / zh-Hans（按服务配置；whisper 助手映射 zh-Hans→zh） | 浏览器有界切片：WAV 范围切片或 MP3 帧切片 16k 单声道 PCM16 WAV（≤32MiB；压缩格式不再整文件解码） | 段级 startMs/endMs；`segmentTiming=segment`，无单词时间不做伪造 | 无凭据、无外部同意；完全本地模式允许 | **真实闭环 PASS（实验性质）**：隔离测试助手包装官方 whisper.cpp v1.5.5 + `ggml-tiny.bin`；英文合成样本 WER 约 0.03–0.08（连续朗读）但对话/数字/专名 WER 可达 0.47–0.77，中文合成 CER 约 0.41–1.00、RTF 最高约 2.18 且可出现段末时间超出音频；**Whisper Tiny 为实验性小模型，中文准确率明显不足，不作为平台默认算力或通用准确率承诺**；无模型文件提交；助手仅测试时启动，非长期服务 |
| OpenAI 兼容音频转写（`openai-compatible` 扩展） | `authorized_provider_direct` | `byok`（https 或 loopback http） | POST `{endpoint}/audio/transcriptions` multipart/form-data：file/model/language/response_format=verbose_json；解析 text+segments(秒→毫秒)；忽略 words，不伪造单词时间；`/models` 健康验证；非回环端点在当前零外发权限下发送前返回 `EXTERNAL_ASR_NOT_AUTHORIZED`（界面同步阻止） | 按模型/服务声明 | 同上有界 WAV | 段级；`segmentTiming=segment/none` | 需要本机凭据引用 + 显式外发同意；完全本地模式阻止；收费/未知费用不自动调用 | **协议 PASS（隔离本地 HTTP 模拟）**；未连接任何真实外部供应商、未读取真实密钥、未发起真实收费请求；非回环真实端点 **BLOCKED**（权限为零） |
| 浏览器本地能力 `browser-native` (asr) | `browser_local` | `browser_builtin` | 探测 `SpeechRecognition`/`webkitSpeechRecognition`；只有显式声明本地才允许本地模式；执行不自动调用可能远端的 SpeechRecognition，返回明确 PENDING_INTEGRATION/UNSUPPORTED | 平台声明 | 未接入实时麦克风 | 无 | 无 | **能力探测/降级 PASS**；实际浏览器本地 ASR 执行未接入（不伪造），完全本地模式未声明本地时 blocked |
| 平台托管（`official_hosted` 预留） | `platform_managed` | `official_hosted` | 仅目录占位与兼容类型；不建设集中推理后台 | — | — | — | — | **NOT BUILT / 兼容架构**；执行显示待接入/阻止 |
| 既有字幕 / 转写复用 | 本地内容导入（非 ASR 适配器） | 本地文件 | `createTranscriptFromSubtitle` 将 SubtitleTrack cues+offsetMs 转为 `subtitle_import`/`subtitle_timing`/`cue` 粒度转写文档；保留确认状态与重叠展示语义；不建立可信对齐 | 字幕语言 | SRT/VTT/LRC 解析结果 | 字幕原始时间 | 无 | **复用 PASS**；仍 `trustedAlignment=false`、`eligibleForSemanticProgress=false` |
| 本地测试适配器 `local-test`（asr） | `user_local_service`（测试专用） | `local` | 既有确定性测试输出 `[local-test]`；不作为真实识别证据 | — | audioRef | 空 segments | 无 | **仅开发测试**；UI/证据明确与真实结果区分 |

## 数据流向与信任边界

- 原声资产不可变；识别窗口只引用 `assetId+range`，不复制音频进书库。
- `browser_local`/`user_local_service` 数据仅在本机；`authorized_provider_direct` 仅在用户明确同意、服务启用、版本/凭据有效、非完全本地、费用允许后由统一执行器发送；`platform_managed` 未建设。
- 任何 ASR 结果时间是推测媒体时间（`asr_inferred`），不是人工确认时间、可信切片或可信语义对齐；翻译/TTS 后续依赖须另行授权并建立可信映射。
- 外部服务失败不自动切换供应商或上传其他模型；离线/取消/限流/超时分别有明确状态与恢复路径。

## Phase II-4-R/4B 补充

- 大型压缩音频提取：MP3 有界帧切片已实现并验证（3min/>15min/30min/60min >16MiB、中段/尾部 30s、VBR、100 窗口、取消/恢复、损坏/替换失效）；接口与设计见 `docs/PHASE_II_4B_EXTRACTION.md` 与 `docs/evidence/asr/phase-ii-4r/extraction-results.json`。
- 质量实验证据：`docs/evidence/PHASE_II_4B_QUALITY.md`（合成语料，真人朗读 NOT RUN）。
- 原文辅助对齐候选：`docs/evidence/PHASE_II_4B_ALIGNMENT.md`（仅词汇候选，用户确认前非可信对齐）。
- 任务/转写事务与存储 v2：`docs/PHASE_II_4_R_TRANSACTION_CONTRACT.md`。
