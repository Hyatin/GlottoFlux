# ADR-034 · 有界压缩音频提取、ASR 规范化事务存储与原文辅助对齐（Phase II-4-R / II-4B）

- 状态：接受（2027-01-01）；补充 ADR-033，保持 ADR-019 客户端优先、ADR-026–028 服务执行与 ADR-032 资产身份/恢复原则。
- 范围：Phase II-4-R 独立评审修复 ASR-R01–R08、II-4B.0 大型压缩音频提取架构、II-4B.1 MP3 有界提取最小闭环、II-4B.2 已有原文辅助对齐契约与基础验证。不进入完整自动翻译、批量 TTS、社区后台、Phase III 或公网部署。

## 决策

1. **稳定书籍逻辑顺序（ASR-R01）**：`AsrChunk` / 转写片段/媒体锚点携带 `bookId, structureRevision, chapterId, chapterOrder, rangeId, rangeOccurrence, chunkOrder, segmentOrder` 稳定逻辑位置；窗口规划按章节逻辑顺序与区间出现序号生成，不因相同音源/时间消除显式保留的出现位置；合并/重识别/锚点排序按逻辑位置与媒体时间，`assetId` 仅作资源身份和最后确定性平局，不决定正文顺序。区间运算排序（`mergeIntervals`）与阅读/播放顺序分离。
2. **保守重复对白合并（ASR-R02）**：同一识别窗口内独立语句默认全部保留；跨窗口仅在相同资产/版本、相同逻辑范围、不同窗口且真实窗口音频重叠、原始时间段一致且规范化正文一致时才合并重叠核心边界重复；证据不确定时保留双方并标记待复核；原始窗口结果不可变。
3. **范围守恒重识别（ASR-R03）**：只有完全位于替换范围内且未受保护（非人工确认/人工修订/原始字幕/未确认锁定）的旧片段才可直接替换；候选片段任何锚点超出选定范围则拒绝；存在部分重叠未受保护片段且无可信时间/文本切点时阻塞破坏性替换（`SCOPE_PARTIAL_OVERLAP_CONFIRM_REQUIRED`），保留完整旧片段、展示候选并提示扩大范围后要求用户确认；`verifyTranscriptScopeConservation` 校验范围外内容等价；逻辑范围（rangeOccurrence/chapterOrder）相同才匹配，避免同音源不同章节误替换。
4. **强制重新识别意图（ASR-R04）**：`AsrTaskIntent` 显式区分 `resume/missing_only/retry_failed/reuse_existing/force_rerecognize/compare_candidate`；显式重新识别使用新意图与操作身份，规划器不复用旧窗口结果，经统一执行器产生真实新调用；正常恢复/继续任务保持已完成窗口去重；UI 在开始前展示范围、是否重新调用模型、是否复用旧结果、预计窗口/费用、旧内容与受保护片段数。
5. **有界压缩音频提取（II-4B.0/4B.1）**：新增可替换 `BoundedMediaExtractor` 接口与注册表；WAV PCM 范围切片；MP3 通过帧头/帧索引（256KiB 有界缓冲扫描，支持 CBR/VBR/ID3/Xing-Info-LAME、损坏跳过）选择目标帧+预卷，有界 LRU 索引缓存，仅将目标帧切片送入浏览器 `OfflineAudioContext` 解码为 16kHz mono PCM16；不整本解码 PCM、不每窗口读整本文件、不上传远程转码；提取器模块懒加载（独立 chunk），普通播放器初始包不引入 MP3 解析代码；不新增运行时依赖（不使用不可用的 WebCodecs AudioDecoder）。
6. **ASR 任务/转写原子事务与规范化存储（ASR-R06/R07）**：`GlottoFlux.asr.<owner>` schema v2 分表：任务摘要/窗口/转写元/当前片段/原始片段/人工撤销；单 IndexedDB 事务原子提交窗口结果+任务状态+转写更新；窗口 claim 使用 `executionId` + pending 状态 CAS，提交校验 execution 防止旧/迟到回调与两标签页重复执行；转写保存修订严格递增 CAS；转写缺失时从本地已保存完成窗口结果确定性重建（不调用模型）；旧 v1 数据一次性迁移；人工撤销改为最多 20 条/≤512KiB 的紧凑差异且自动识别追加不写撤销；列表 API 不加载其他书/整本正文，自动追加只写变化片段。
7. **原文辅助对齐（II-4B.2）**：新增 `AlignmentLayer` 分离 `original_text/raw_asr/corrected_transcript/alignment_candidate/user_confirmed_alignment`；词汇本地对齐候选带可逆原文偏移、置信度、一对多/多对一、重复对白、人名、广告/旁白/缺失/增补缺口；繁简差异独立评价（有限表，记录原始与简化归一化相似度）；自动候选 `trustedAlignmentAuto=false`、`forcedCompletion=false`，用户接受/拒绝只改变候选层，不覆盖原文、不直接声称可信强制对齐完成。
8. **资源守卫与性能脚本诚实状态（ASR-R08）**：任何阶段（含最终检查）系统级或进程级阈值违规必须 `guard_stopped`（非零退出码）或明确 `BLOCKED`，不得 PASS；同步 CPU 性能任务使用独立 worker-thread 守卫经 SharedArrayBuffer 采样；保留原始错误 PASS 证据并分列功能/资源结果；不降低阈值、不暂停/终止其他项目。

## 影响与限制

- 新增 `packages/contracts/src/{alignment-assist,asr*}.ts`、`packages/application/src/{mp3,alignment-assist,asr}.ts`、`apps/web/src/{media-extract,asr-audio,asr-store,asr-runner,audio-transcription}.ts(x)` 及测试/验收脚本；存储 schema 从 v1 升级 v2 并自动迁移。
- 浏览器 MP3 切片对齐基于本机 Chromium 156 实测解码延迟常数（529 samples），不同浏览器实现可能偏移；仅验证本机环境。
- Whisper Tiny 仍为实验性小模型，中文 CER 高、耗时 RTF 达 2.18、时间戳可超界；不代表平台默认算力或真人准确率；不新增/下载模型。
- 对齐仅为词汇级候选辅助，不是神经强制对齐；用户确认前不得作为翻译/TTS 可信依赖。
