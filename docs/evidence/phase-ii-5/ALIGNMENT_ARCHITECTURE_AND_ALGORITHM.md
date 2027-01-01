# Phase II-5A 跨语言版本对齐架构与算法说明

## 模型（已纳入正式契约）
`packages/contracts/src/cross-language-alignment.ts`：Work → Edition（bookId/language/role/sourceRevision）→ SemanticAnchor（chapter/paragraph/sentence/offset/textHash/ordinal）→ AlignmentRevision（groups/chapters/unmatched/localRanges/undo）→ AlignmentGroup（left/right anchors、evidence、state、score）→ AlignmentTask。
- 保留 `AlignmentReviewState`: `unmatched / structurally_aligned / inferred / needs_review / user_confirmed / verified`。
- 自动流程只产生 `structurally_aligned / inferred / needs_review`；`isTrustedAlignmentState` 仅 `user_confirmed/verified` 为真；仅这些关系可为未来细粒度双语播放/统一语义推进开放。
- 版本只存锚点与元数据，不复制全文；原文由既有 `GlottoFlux.texts.<owner>` 不可变来源提供；对齐写入独立 `GlottoFlux.alignment.<owner>`。

## L0 结构解析
- `parseEpub` 拒绝 `META-INF/encryption.xml`/`rights.xml`（DRM 明确 BLOCKED）；合法 ZIP 目录条目被安全跳过，路径仍拒绝绝对路径/`..`/反斜线/NUL/超深。
- `buildEditionStructure` 用语言无关段落/句子切分；章节标题标记支持阿拉伯/全角/中文数字/Roman、Chapter/§/第…章回节幕、卷/部/册/Volume/Part/Book 及前言/序章/尾声/后记/附录/译者注等结构类别；不包含任何小说专有标题/人物规则。
- `summarizeEditionStructure` 仅输出匿名结构统计（章节/段/句/字符/词/重复/疑似前置后置/长度分布）。

## L1 章节候选匹配
- 章节特征：结构 marker、标题形状、长度单位（CJK 字符 + Latin 单词 ×2.4 + 数字组等，减少中英字符密度偏差）、数字/日期 token Jaccard、共享 token、段落/句数比例。
- 强唯一结构 marker 先行匹配（允许章节重排并标记 orderDelta/orderAnomaly）；其余用带窄带序列 DP（1:1 + 单侧 gap），未达阈值保持未匹配；绝不按数组序号强制配对。

## L2 句子特征
- 语言无关特征：长度单位比、数字/日期交集（冲突数字显著负分，单侧数字弱负分）、共享 token、标点/疑问/感叹/省略/破折号与引号对话结构、章节局部数字上下文。
- 段落边界约束：多句组（1:2/2:1/2:2）若跨越不同段落加罚，防止把跨段句子错误合并。

## L3 带状动态规划
- 状态 `(i,j)` 由前 1–2 句转移支持 1:1、1:2、2:1、2:2 与单侧缺口；带宽 W 自适应但有界（≤96），score 仅保留前一行、回溯方向矩阵 O(N·W) 字节，禁止 O(N×M) 全矩阵。
- 不确定区域：未达阈值走 gap 并输出未匹配锚点；人工 anchor 将章节切分为有界窗口分别重算并记录 `localRanges`；受保护确认组通过 manual anchors + `protectedGroups` 保留。
- 章节对齐耗时 1200×1200 句合成章节约 1.4–2.5 秒（含测试框架），不构造全量相似矩阵；详见下方性能与测试日志。

## L4/L5 接口
`AlignmentProvider` 接口（`semantic_l4` / `model_l5`，含 enabled/localOnly）已定义；本轮默认未提供/未启用，不下载模型、不调用外部服务，即使传入 provider 也仅记录 warning 不自动调用。

## 存储、审校与安全
`alignment-store.ts`：work/edition/head/revision/task；CAS `expectedRevision` 防两标签冲突；紧凑 undo（每条保存变更前后 groups，≤20 条/512KiB 级别）；`confirmAlignmentGroups`（范围影响提示，不默认全书）、`linkAlignmentAnchors`（人工连接，受保护冲突显式拒绝）、`unlinkAlignmentGroup`、`splitAlignmentGroup`、`mergeAlignmentGroups`、`undoAlignmentEdit`、`markAlignmentRevisionsStaleForSource`；完成任务/修订只保留必要元数据；私人生命周期注册表清理。

## 复杂度
- 结构构建 O(total chars + total sentences)；章节匹配 O(C_l·W_c + C_l·features)；章节内句子对齐 O(N_ch·W_s)（每句特征预计算，缓存仅在单章局部）；内存与最大章节句数×带宽线性，而非 N×M。
- 长时间条数据：见 `PRIVATE_EPUB_ANONYMOUS_ACCEPTANCE.md`（匿名规模）与 `ALIGNMENT_SYNTHETIC_ACCURACY.md`。
