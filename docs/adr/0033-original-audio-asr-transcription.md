# ADR-033 · 原声音频识别架构、分块任务与转写校订（Phase II-4.0–4.4）

- 状态：接受（Phase II-4，2027-01-01）；修订/扩展 ADR-030、031、032，保持 ADR-019 客户端优先与 ADR-026–028 服务执行原则。
- 范围：II-4.0 原声识别架构、II-4.1 语音识别任务与音频分块、II-4.2 ASR 适配器与真实本地识别最小闭环、II-4.3 转写校订与媒体时间映射、II-4.4 音频工作区真实内容制作体验。不进入完整自动翻译、批量 TTS、社区后台、Phase III 或公网部署；不调用真实收费供应商，不读取用户真实凭据。

## 决策

1. **客户端自治与隐私边界**：ASR 任务、原始识别结果、转写文档、校订与临时音频切片全部按 owner（游客/账户）隔离保存在本机 IndexedDB/内存；GlottoFlux 账户 API/SQLite/同步 Outbox/日志/导出不接收私人音频、文件名、正文、字幕、转写、完整语义索引或任务内容。账户删除同时删除账户 ASR 分区。外发只在用户明确授权后按选定服务与范围进行；完全本地模式阻止外部供应商；错误不自动切换供应商或自动上传外部模型。本轮真实供应商外发权限为零，真实识别仅使用隔离本机 whisper.cpp 助手与本地模拟供应商协议测试。
2. **四类执行环境**：`browser_local`（浏览器原生能力探测，未确认本地时明确降级/阻止）、`user_local_service`（用户自行启动的本机回环服务适配器）、`authorized_provider_direct`（授权外部供应商直连，经统一执行器同意/凭据/费用守卫，本轮仅 OpenAI 兼容音频转写协议 + 隔离本地模拟验证）、`platform_managed`（仅保留兼容架构，不建设集中推理后台）。环境由服务连接类型明确映射并在界面显示真实数据流向。
3. **复用已有服务与服务执行体系**：服务选择进入既有 AI 服务中心（`ServiceProfile`/默认服务/模型/语言/费用/健康）；执行统一经 `ServiceExecutor`（本地模式/显式同意/凭据存在与撤销/收费或未知费用阻止/取消/幂等/预算账本/有界缓存），不将供应商、模型或请求协议写入播放调度核心 `@glottoflux/core`。新增 `glottoflux-local-asr`（loopback only）与 OpenAI 兼容 `/audio/transcriptions` multipart 适配链路；浏览器原生 SpeechRecognition 仅检测，不自动使用可能含远端的识别；已有字幕可导入复用为转写来源。
4. **有界分块与任务状态**：任务选择支持整本、章节列表、当前章节、明确媒体范围、仅缺失结果、仅失败窗口。音频分块只引用不可变 `AudioAsset`+`MediaRange`（默认最大 60s、重叠 2s、可配置且重叠不超过半窗口，硬上限 100k 窗口），每块有确定性 `chunkFingerprint`、`reuseKey`、输入窗口 `[mediaStartMs,mediaEndMs)` 与无重叠输出核心 `[coreStartMs,coreEndMs)`；结果合并裁掉重叠区并去重边界重复文本。任务状态区分 queued/processing/waiting_external/waiting_authorization/waiting_budget/waiting_review/partially_complete/complete/failed/cancelled/paused；每完成一块即持久化窗口结果，恢复/续跑不重复调用已完成窗口；输入范围变化只失效重叠窗口；服务切换保留已完成结果并只对未完成窗口应用新 reuseKey；支持暂停/继续/取消/失败重试/服务切换。禁止整本加载为 PCM；WAV PCM 直接按字节范围有界切片并重采样为 16k 单声道 PCM16，压缩格式仅在受限文件大小/时长内解码，超限明确拒绝而非整本解码；临时输入切片在单块调用后回收，不写入书库。原声资产保持不可变。VAD 为可替换接口，本阶段提供非语义的本地能量/静音检测（`energy_silence_v1`），不宣称语义 VAD。
5. **ASR 时间与可信度分离**：ASR 片段/段落时间标记为 `asr_inferred`、`segment` 粒度，仅作为媒体定位证据；无单词级时间戳时不通过平均分配伪造单词时间。ASR 结果 `trustedAlignment=false`、`eligibleForSemanticProgress=false`，不自动成为可信切片、语义对齐、翻译或 TTS 依赖。`AudioMediaProgress` 与故事游标不受 ASR 任务或转写片段播放影响。
6. **可校订转写文档**：转写文档保存 `originalSegments` 不可变快照与当前 `segments`，每段记录来源（asr/subtitle_import/manual_input/asr_revision/user_correction）、provenance（chunk/service/model/language/createdAt/revisedFrom/note）、`timingTrust`、`timingGranularity`、`reviewStatus`、`userConfirmed`、`manualEdit`、媒体锚点数组 `media[]`（支持多条文本共享同一媒体范围、一条文本多锚点、跨块与重叠关系）。支持文本编辑、确认、标记待复核、拆分（未提供人工切点时共享原锚点并标 `shared`，不平均分配时间；提供人工切点时才标 `manual_confirmed`）、合并（锚点并集，多对多）、人工时间调整、有界撤销栈（20）、恢复原始识别、重新识别选中范围生成候选（默认比较后由用户决定，只替换范围内未确认/未人工修订片段，已确认/人工修订/原始字幕片段受保护）。ASR 重新切句或范围调整沿用 ADR-032 的 R3-01 统一媒体恢复逻辑。
7. **工作区体验**：转写能力嵌入现有音频播放器工作区，不重建播放引擎、不创建第二个音频宿主；点击转写片段复用原播放器 `seekToMediaMs(assetId)` 播放并在片段末端停止。界面显示处理位置/数据流向/模型/识别语言/预计窗口与用量/费用（免费/收费/未知，收费与未知当前阻止）、范围、窗口进度/失败原因、暂停/取消/继续/切换服务、高级分块折叠；普通用户不需理解内部任务/资产 ID。任务与转写支持刷新、完整浏览器重启恢复、断网本地编辑与明确失败、账户/游客隔离。

## 影响与限制

- 新增 `packages/contracts/src/asr.ts`、`packages/application/src/asr.ts`、`apps/web/src/{asr-store,asr-audio,asr-runner,audio-transcription}.ts(x)`、`scripts/asr-local-server.mjs` 及相应测试/验收脚本；扩展 `ServiceCapabilityRequest/Result` ASR 音频负载、`AdapterHttpRequest.bodyBase64`、OpenAI 兼容与浏览器原生/本地 ASR 适配器、服务目录 `glottoflux-local-asr`。
- 真实本地识别仅使用隔离测试目录中的官方 MIT whisper.cpp v1.5.5 源码与 `ggml-tiny.bin`（约 74MiB，在 300MiB 下载限额内，模型不提交仓库、不作为产品默认算力或长期服务）；真实结果仅作为该样本/模型/环境的工程证据，不作准确率泛化承诺。
- 平台托管推理后台、完整自动翻译、批量 TTS、社区/Phase III 未实现且不授权；长压缩音频有界解码上限明确拒绝；真实外部供应商 ASR 外发权限本轮为零。
