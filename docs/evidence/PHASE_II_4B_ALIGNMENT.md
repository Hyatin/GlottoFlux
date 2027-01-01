# Phase II-4B.2 已有原文辅助对齐基础报告

状态：**PASS（领域契约 + 基础词汇匹配 + 小型夹具闭环）**；完整神经强制对齐模型 **NOT BUILT / 本轮不要求**。实现：`packages/contracts/src/alignment-assist.ts`、`packages/application/src/alignment-assist.ts`；测试：`tests/alignment-assist.test.ts`（11 项 PASS）；原始夹具结果：`docs/evidence/asr/phase-ii-4r/alignment-assist-results.json`。

## 1. 后续处理优先级（正式确立）

1. **已有可信字幕优先复用**：`createTranscriptFromSubtitle` 保留 `subtitle_timing` / `confirmed` 状态，不自动重建可信对齐。
2. **已有原文和音频优先辅助对齐**：使用原文（小说正文/已有语言表示）与原始/校订转写候选做文本级匹配，生成可审核候选；不直接用低质量 ASR 替换正确原文。
3. **仅有音频才依赖完整 ASR**：先识别再人工校订；ASR 时间仍为 `asr_inferred`。
4. **已有双语原文复用对应语言表示**：对齐候选只引用原文偏移，不覆盖正文/其他语言表示。

## 2. 严格分层（`AlignmentLayer`）

`original_text`（不可变原文） / `raw_asr`（原始 ASR 结果） / `corrected_transcript`（人工校订转写） / `alignment_candidate`（自动匹配候选，`trustedAlignmentAuto=false`、`forcedCompletion=false`） / `user_confirmed_alignment`（用户接受后的确认层，`acceptedByUser=true` 但仍非自动强制完成）。

- 候选函数 `buildAlignmentCandidate` 只接收原文与转写文本，返回独立 `AlignmentCandidate`；不修改原文对象/字符串，`originalTextUnchanged:true` 恒成立。
- `acceptAlignmentCandidate` / `rejectAlignmentCandidate` 仅改变候选层与状态/决定时间，不覆盖原文、不修改原始 ASR 快照。
- 自动候选**绝不**直接标记 `trustedAlignment` 或可信强制对齐完成；仅用户接受后进入 `user_confirmed_alignment` 层供后续（独立授权的翻译/TTS）参考。

## 3. 文本规范化与可逆偏移

`buildNormalizedTextView(text, options)` 返回 `normalized`、`normalizedToOriginal[]`、`originalToNormalized[]`、`units`：

- 中文标点/符号/空白移除（Unicode `\p{P}\p{S}` + 空白）；英文大写转小写（`foldCase` 默认 true，可关闭）；数字默认保留（`keepDigits` 可设为 false 并在 metrics 记录 `numbersFiltered`）。
- 每个规范化字符保存原 UTF-16 偏移，可逆校验通过（`alignment-assist-results.json.reversibleOffsetMappingCheck.roundTripOk=true`）。
- 繁简差异**独立评价**：匹配使用项目有限繁→简表生成简化归一化视图（记录 `traditionalFoldChangedOriginal/Transcript` 与 `scriptDifferenceEvaluatedSeparately`），同时分别报告 `rawNormalizedSimilarity` 与 `simplifiedNormalizedSimilarity`；该表仅用于本轮夹具评价，不是完整 OpenCC 转换器，已在契约/文档声明。

## 4. 匹配算法（`lexical_local_alignment_v1`）

- 使用原文/转写规范化 units（CJK 单字、拉丁/数字连续词），对每个转写片段在原文游标后的后缀做有界 Smith-Waterman 本地 token 对齐（匹配 +3、错配 −1、空位 −2），单调游标支持重复对白/重复语句依次映射到后续出现位置。
- 每个候选片段输出 `originalStart/End`（原文 UTF-16 可逆偏移）、`originalText`、`transcriptText`、`confidence = matchedUnits / max(spanUnits, transcriptUnits)`、`kind`、`matchedUnits/originalUnits/transcriptUnits` 与 notes。
- 缺口：
  - `transcript_extra`：无法匹配或置信度低于阈值（默认 0.45）的转写片段（片头广告、旁白、演播增补/改编）。
  - `original_missing`：位于已匹配片段之间、未被任何转写覆盖的原文区域（缺失原文/音频跳读/删减）。
  - `original_addition`：位于全部已匹配范围之前/之后的未覆盖原文（额外标题/原文增补）。
- 一对多/多对一：按原文标点句界识别；同一原文句被多个转写片段覆盖标 `one_to_many`，单个转写片段跨多个原文句标 `many_to_one`；低置信度候选标 `partial`。
- 人名/地名：按 token 容错匹配并报告部分匹配置信度；不做语义或音素模型推断。

## 5. 小型夹具闭环结果

`scripts/alignment-assist-report.mjs` 9 组夹具 PASS（`alignment-assist-results.json`），`tests/alignment-assist.test.ts` 11 项 PASS：

- 中文带标点噪声 ASR：正确映射原文区间（`originalStart/End` 精确到含标点原文切片），置信度 >0.8。
- 重复对白 `好 好 / 不 不 不 / Yes Yes / No No No`：逐次单调映射，保留每一次重复。
- 英文大小写：`the rain...` 与 `The Rain...` 匹配；数字过滤变体记录 `digits_filtered`。
- 繁简差异：原始相似度 < 简化归一化相似度（`scriptDifferenceEvaluatedSeparately=true`），原文仍保留繁体原样。
- 人名/地名缺字（张三/北京）：候选置信度 >0.6，报告部分匹配。
- 片头广告/旁白：至少 2 个 `transcript_extra` 缺口，不映射为正文。
- 音频跳读/缺失原文：中间缺失句产生 `original_missing` 缺口。
- 原文增补：前置标题产生 `original_addition` 缺口。
- 一对多（`她轻轻` + `打开了门` → `她轻轻打开了门`）与多对一（两原文句 → 一个转写片段）分类正确。
- 用户接受/拒绝：状态 `accepted/rejected`、层 `user_confirmed_alignment/alignment_candidate`、`acceptedByUser` 正确，原文字符串与原始候选对象不变；`forcedCompletion=false`、`trustedAlignmentAuto=false`。

## 6. 已知限制

- 仅词汇级本地对齐，不处理同音字/音素/语义改写、语序大幅调整、多说话人；对噪声 ASR 的容忍有限；阈值/启发式缺口分类需人工复核。
- 繁→简表有限，仅作独立评价演示；完整繁简转换需后续引入许可明确的库（需单独评估许可/体积）。
- 自动候选不是可信强制对齐；后续翻译/TTS 必须独立授权并仅使用用户确认片段或经审核可信对齐。
