# Phase II-4-R2 转写一致性残余修复报告（R4-01 / R4-02 / R4-03）

## 基准与失败证据

- 基准提交：`5095efe2b102c1c41a8c530caefca83d498cbd1e`（分支 `phase-ii/content-and-direct-services`）。
- 修复前在干净工作树运行 `tests/review-fixes-11.test.ts` 的 6 个基准回归全部失败，原始输出保存于 `r4-baseline-failures.txt`（缺失同章第二 occurrence 被误判已覆盖、legacy 覆盖误判、语言/模型/资产版本变化未重开、R4-02 排序产生 `A,C',B,D'`、R4-03 产生 `A',B',C',D',B` 重复/错位）。

## R4-01 物理媒体覆盖 vs 逻辑引用

- 契约 `AsrMediaRange` 增加可选 `language/serviceId/modelId/transcriptDocumentId/segmentId`，逻辑位置字段保留 `bookId/structureRevision/chapterId/chapterOrder/rangeId/rangeOccurrence`；规划结果 chunk 携带完整 `assetId/assetVersion/mediaStartMs/mediaEndMs/coreStartMs/coreEndMs/chapterOrder/rangeOccurrence`。
- 规划器 `coverageMatchesEntry` 按逻辑位置、语言、服务、模型、资产版本（存在时）与媒体重叠匹配；缺少完整 occurrence 的旧覆盖信息在物理范围被多次引用时保守不视为已覆盖，唯一引用时仍兼容；`missing_only` 只扣除匹配覆盖范围。
- 同物理推理可被新逻辑引用复用（`attempts=0`，无重复模型调用），但 chunk ID 纳入逻辑位置（`-c<chapterOrder>-o<occ>-k<chunkOrder>`）确保不同逻辑引用得到不同转写片段 ID，不互相覆盖（浏览器验收发现并修复了复用 chunk 同 ID 导致覆盖的真实缺陷）。
- 单元：`tests/review-fixes-11.test.ts` 覆盖多章节/同章节重复、legacy 覆盖、语言/模型/资产版本差异、人工编辑/删除/重排/拆分合并/替换与复用推理。
- 真实 Chromium：`scripts/r4-accept.mjs`（`r4-browser/results.json`）发现同一资产范围被两章引用时 `missing_only` 为第二章生成独立逻辑片段（`chapterOrder=0/1`、`rangeOccurrence=0/1`、不同 segment ID），提供者调用 `1→1`、复用批次 `attempts=0`。

## R4-02 持久文档顺序

- 新增 `compareTranscriptSegmentsForDocument`：按 `chapterOrder → anchor startMs → anchor endMs`（不依赖任务局部 `chunkOrder/segmentOrder`）给出等价顺序；`apps/web/src/asr-store.ts` 读取与 `scripts/asr-*.mjs` 原始 IDB 校验使用同一文档比较器。
- 局部重识别、异步完成、分片/乱序合并均通过文档比较器写入稳定顺序；不整本重写，保留段落/片段 ID 与原始快照。
- 单元：随机分区/完成顺序/本地重识别/序列化往返（`review-fixes-11.test.ts`）。
- 真实 Chromium：对重复物理范围第二章本地重识别、应用、刷新后顺序保持 `第一逻辑引用原文 | 本地重识别新文本-2`（`r4-browser/results.json`）。

## R4-03 受保护片段冲突、去重与 undo

- `applyReRecognizedTranscript` 在应用前做完整保护冲突分析（包含单锚点包含、跨越受保护范围、多锚点/歧义冲突）；受保护片段保持原位、不重复文本、不静默删除；仅冲突候选被排除或整批显式阻断（`PROTECTED_SEGMENT_CONFLICT_REQUIRES_REVIEW` / `MULTI_ANCHOR_PROTECTED_CONFLICT` / `CANDIDATE_CONFLICTS_PROTECTED`）。
- `TranscriptUndoEntry` 扩展为多位置恢复项 `restore:[{segment, originalIndex, prevId, nextId}]` + `removeIds`，undo 将多段非连续替换恢复到原始邻居位置，不保存整本快照。
- 单元：首/尾/多段/全保护、跨越冲突、多锚点冲突、异步追加后 undo、多轮 undo（`review-fixes-11.test.ts`）。
- 真实 Chromium：确认非连续第 1/3 段后整章重识别只替换中间段并保持顺序；undo 恢复 `保护段一|待替换段二|保护段三`；全保护状态候选被阻断且不重复（`r4-browser/results.json`）。

## 状态

| 项目 | 状态 | 证据 |
| --- | --- | --- |
| R4-01/02/03 纯逻辑与随机回归 | PASS | `npx vitest run tests/review-fixes-11.test.ts` 10/10 |
| R4-01/02/03 真实 Chromium/IndexedDB | PASS | `docs/evidence/phase-ii-5/r4-browser/results.json`（4 项） |
| 既有 ASR-R 回归 | PASS | `npm run test:asr-r` |
| ASR 存储/恢复 100/1000 窗口 | PASS | `npm run test:asr-store` |
| 既有音频/文本/账户/服务回归 | PASS | 见 `ACCEPTANCE_REPORT.md` |

已知限制：R4-02 的章节重排/资源替换等结构级场景以纯逻辑与既有音频 R 回归覆盖；真实浏览器验收使用隔离回环模拟 ASR（非真实语音识别质量证据）。真实浏览器重识别若中断仍按既有至少一次语义处理，已完成批次不重复。
