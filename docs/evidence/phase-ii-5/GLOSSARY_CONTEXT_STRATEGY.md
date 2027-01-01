# 术语表与上下文策略

- 作用域：全局术语表 + 本书术语表（本书优先；本书 disabled 压制全局同键）。
- 术语状态：`forced`（40）> `preferred`（30）> `candidate`（20）> `pending`（10）；`disabled` 不参与解析。
- 类别：`person / place / organization / item / term / title / fixed_expression / custom`；支持 variants、大小写敏感、备注、userConfirmed。
- 保护：用户确认/forced 术语不能被 AI 候选/待定覆盖（`CONFIRMED_TERM_PROTECTED`）。
- 操作：添加/更新（同源同类别 upsert）/停用/删除/导出 JSON/导入 JSON（校验 schema、唯一 ID、状态与类别枚举）。
- 上下文模式：`none / previous_sentences / current_paragraph / previous_paragraph / chapter_background / user_allowed_terms`；`maxPreviousSentences ≤20`、`maxPreviousParagraphs ≤5`、`maxContextChars ≤4000`；只取当前/此前范围，`exposeFuture:false`。
- 只注入当前源句实际命中的术语（source 或 variants）；无命中不加入提示，避免整本术语灌入。
- 复用键包含实际相关术语指纹与 contextId；因此仅修改相关术语/相关上下文的片段失效。
- 术语变化失效：`invalidateTranslationSegmentsForGlossary` 只处理包含变更术语表面的片段；未保护片段变 `stale`+needsReview 并清除 reuseKey；已确认/人工片段只加 needsReview，不覆盖文本。
- 真实浏览器验收：添加术语「安静」仅 1 个受影响片段变 stale，其他（含受保护）不变；`translation-regression/results.json`。
