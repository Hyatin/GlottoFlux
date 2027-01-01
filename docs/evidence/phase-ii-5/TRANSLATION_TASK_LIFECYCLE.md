# 翻译任务生命周期与事务

## 规划
`planTranslationTask`（`packages/application/src/translation.ts`）接收源片段、选择、服务绑定、术语表、上下文策略、批策略、既有片段与缓存条目；输出不可变 `TranslationTask`：
- 状态：`queued | processing | paused | waiting_external | waiting_authorization | waiting_budget | waiting_review | partially_complete | complete | failed | cancelled`
- 批次状态：`pending | processing | done | failed | cancelled | reused`
- 复用：匹配 reuseKey 或同 owner scoped cache 的片段进入 `reusedSegments` 并物化，不产生模型调用；强制重译/候选对比禁用复用。
- 受保护片段由规划器列入 `skippedProtectedSegmentIds`，不请求服务。
- 超限单片段生成 `failed` 批次 + `SEGMENT_EXCEEDS_PROVIDER_LIMIT`。

## 执行
`runTranslationTaskLoop` 按单批串行执行（maxConcurrency 为上限，本轮固定 1）：
1. `claimTranslationBatch`：IndexedDB 事务内检查任务/批次状态与 execution token，CAS 防止多标签重复认领。
2. `executeTranslationBatch`：通过统一 `ServiceExecutor` 校验 localOnly、consent、凭据/撤销、预算、费用身份；调用适配器；按 `validateTranslationBatchResult` 校验/重排稳定 ID。
3. 成功：`commitTranslationBatchAtomic` 在单事务写入任务完成状态、仅变更的译文片段、文档元数据与 scoped cache；重复提交同批次返回 duplicate，不重复计费/调用。
4. 授权/预算/重试类失败：`waitTranslationBatchAtomic` 将批次重排 pending 并设置 waiting 状态与 waitReason；永久失败：`failTranslationBatchAtomic` 标记批次 failed，并仅将无译文的未保护片段标记 failed（保留旧可用译文）。
5. 恢复：`repairTranslationTasks` 将崩溃遗留的 processing 批次重置 pending；已完成批次绝不重发。暂停/取消先事务更新任务状态，再中止进行中请求。

## 选择与意图
`whole_book / current_chapter / chapters / paragraph / sentence / range / missing_only / failed_only`；意图：`translate / force_retranslate / compare_candidate / retry_failed / reuse_existing`。候选对比任务 `purpose=compare_candidate` 不写目标文档，完成后生成独立 `TranslationCandidate`，由用户显式接受/保留/拒绝。

## 校验矩阵（协议测试 PASS）
缺失、重复 ID、未知 ID、空白、HTML、非法 JSON、HTTP 200 业务失败、429 Retry-After、超时、连接中断、HTTP 5xx、拒答、额外解释、目标语言明显不符、截断、异常长度、乱序重排、合法相同译文、授权/本机模式/凭据撤销/预算持有。
