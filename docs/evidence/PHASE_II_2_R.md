# Phase II-2-R 独立评审修复报告

- 基准：`fac1f21bb588c8efbf4042907a798235490f882e`
- 原始失败：`docs/evidence/if4/tr01-tr02-baseline-failures.log`（`tests/review-fixes-6.test.ts` 基线 5 失败）与 `docs/evidence/if4/tr03-baseline-repro.log`（真实 Chromium 导入损坏备份 `chapterCount=2`、重复 index 0，基线静默成功只留一章）。
- 修复后：`docs/evidence/if4/tr03-after-fix.log` 明确拒绝 `DUPLICATE_CHAPTER_INDEX · chapters[1].index`，无书/章节写入。

## 修复
- **T-R01**：`cleanTextMapped` 生成清理文本到原始来源的压缩 `SourceSpan` 映射；`originalText` 不可变，清理/固定行/页眉页脚/空行/换行规范化/切章不覆盖原稿；单 TXT/多 TXT/粘贴/双语/双文件/EPUB 保留来源；`cleanupChapters` 保留原始；`sourceIntegrity: complete|legacy_unverified`，旧备份/旧书缺失来源标记未验证，不伪造恢复；存储 `originals` 保留原始，人工编辑清除映射并保留原稿，备份导出/导入保留来源引用。
- **T-R02**：`splitChapterOperation`/`mergeChaptersOperation` 统一领域算法，UI 删除重复实现并调用；单语/双语、可信边界一对一、多对一、人工双侧切点、不可信对齐阻塞、跨切点对齐移除并标记待重新关联、非受影响确认保留、范围校验、原稿/母语/对齐/后续偏移平移；拆分后合并不插入额外分隔符（可逆），合并保留双侧正文；`validateAlignmentLinks`。
- **T-R03**：`validateTextBackup` 在任何事务前完整校验 schema/字段/类型/ID/章节索引唯一性/范围/数量/标题/原始来源/对齐范围/重复 ID/位置/来源完整性/版本/异常字段与上限；旧版缺失可选字段兼容标记 legacy；`importTextBackup` 全量验证后单事务导入，同 ID 生成新 ID 不覆盖，失败原子回滚。
- **T-R04**：`recomputeImportDerived` 基于章节重算目标/母语字符数、章节/忽略语义、能力、对齐状态、`contentHash`（正文身份）、`sourceIdentity`（来源身份）、`structureIdentity`（结构身份）；预览每次改名/重排/拆分/合并/忽略/恢复/清理后重算并重新检测重复/版本关联；忽略章节在预览统计与保存/阅读/导出中一致（确认时过滤，不写入书库）。
- **T-R05**：`alignmentPage`/`alignmentPageForTargetOffset`/`searchAlignmentLinks`/`boundedSentenceWindow` 有界分页（20/页）、按目标偏移定位、检索分页、目标/母语句子窗口前后移动；移除 100 条与 40 万字符硬截断；支持 101/1000/章末链接及 500k 母语字符窗口（单测），UI 支持任意页定位与编辑。
- **T-R06**：本轮真实 Chromium 验证保持 300k 中文字符（导入/存储/首次打开/跳章/冷恢复），1M/3M/5M/10M 浏览器全链路 **NOT RUN**（未执行，不以 Node 纯逻辑冒充浏览器）；Node `test:text-perf` 仍覆盖 100k–10M 纯逻辑性能。

## 验证
- `tests/review-fixes-6.test.ts` 15 项、`tests/text-import.test.ts` 14 项、全量 **28 文件 373 项** PASS；lint/typecheck/build/diff check PASS；`test:text` 32 项 PASS（11 张截图，含原播放连续/隐私/quota 回滚/账户隔离）。
- 未单独自动化：备份导入并发/事务中止浏览器注入、同一 ID 已有书保留的浏览器用例、T-R05 101/1000 链接浏览器 UI 操作（领域与 UI 分页已实现，单测覆盖 1200 链接/500k 母语窗口）；列为 NOT RUN/PARTIAL。
