# 合成双语夹具对齐准确率报告

夹具：`tests/alignment-versions.test.ts` 固定原创中英合成章节（非商业内容，人工固定真值），覆盖完全 1:1、1:2、2:1、缺失句、章节重排、单侧附录/译者注、重复句、极短句、数字/日期、对话/引号、混合章节类型。
- 输出指标：Precision / Recall / F1 / coverage / unmatched rate / wrong-forced rate / 分状态精度，由 `evaluateAlignmentAgainstTruth` 计算。
- 运行结果（最终）：`Tests 4 passed`；主要夹具 `precision = 1.0, recall = 1.0, f1 = 1.0, wrongForcedRate = 0.0`（自动状态仅 inferred/needs_review，无 verified/user_confirmed）；未匹配左侧含中文独立独白，右侧含英文独立句，附录/译者注分别保持未匹配。
- 已覆盖断言：1:2 与 2:1 组形态存在；章节重排 `orderDelta` 与 `order_delta_warning`；`manualAnchors` 局部重算范围；`protectedGroups` 在重算中保留 user_confirmed；大章节 1200×1200 句有界窗口耗时与组数通过。
- 说明：此准确率为合成夹具上对固定真值的分组级指标；不代表私人真实小说的语义准确率。私人小说无人工真值，仅报告结构/候选覆盖率与待复核比例。
