# ADR-037 · 翻译任务所有权、范围授权与持久预算

- 状态：已接受（Phase II-5-R TR-R01/R02/R03/R04/R05/R06/R07）
- 关联：ADR-019、ADR-027、ADR-028、ADR-035
- 规格/证据：`docs/evidence/phase-ii-5/PHASE_II_5_R_FIX_REPORT.md`、`TRANSLATION_TASK_LIFECYCLE.md`

## 决策
1. **统一私人数据生命周期（TR-R01）**：`apps/web/src/private-lifecycle.ts` 注册表负责按 owner 清理/中止在途/登出钩子；账户删除先 `abortInFlight`，再按注册顺序执行带重试的 erase，失败保留 pending 标记并在 online/focus/启动重试；翻译库 `eraseTranslationData` 先清空所有 store 并设本地 tombstone 再尝试删除数据库，迟到响应/写入被 `OWNER_ERASED` 拒绝，不重建私人库；正常登出只清 session 凭据并中止在途，持久资料保留；源书删除保留并标记衍生译文 `sourceUnavailableAt`。
2. **任务租约与围栏（TR-R02）**：任务头持久化 `executionOwner/executionFence/leaseExpiresAt/heartbeatAt`，批次记录 `executionOwner/executionFence/dispatchState/operation`；`repairTranslationTasks` 只恢复租约过期的任务，观察标签页不重置有效租约；claim/预发送/每次 transport/响应标记/提交均检查最新 owner+fence+lease；暂停/恢复/重试清空旧 operation 以分配新序列；收费/未知费用已发送但结果未知标记 `OUTCOME_UNCERTAIN`，不无条件重发。
3. **切换服务重新规划（TR-R03）**：`replanTranslationTask` 保留已完成批次与原始来源，仅对未完成/指定未确认片段按新 provider/adapter/service/model/prompt/params/协议/上下文/有效术语/批次限制重新分批与重算复用键；支持继续未完成（默认）、重译未确认（保护人工/确认）、独立候选对比三种模式；切换清除旧授权要求重新授权。
4. **任务范围绑定授权（TR-R04）**：`TranslationAuthorizationBinding` 绑定 owner/workspace/taskId/provider/service/adapter/endpoint/model/语言/目的/书与源修订/选择指纹/发送字段/上下文/术语/成本类别/预算上限/版本/有效期/撤销；主任务/重译/候选分别建授权；服务地址/模型/prompt/参数/协议/成本/上下文/术语/预算变化或撤销/过期/身份变化/localOnly/凭据撤销/服务禁用均在异步等待后与每次真实发送前实时重验，未授权 transport 调用为 0。
5. **规范化存储与复杂度（TR-R05）**：v2 IndexedDB 拆分 `taskHeaders/batches/batchItems` 等；单批提交只读取任务头、当前批次与 items、文档元数据、批次涉及片段与必要缓存，不再读取整本或整任务；认领不重写全任务；列表/恢复读取摘要与分页；完成/取消任务清理入口及无人任务的重复 items；缓存上限 2000 可释放；迁移 v1 旧数据先写新记录再标记完成，保留旧表保护。提供分类逻辑字节统计。
6. **持久预算与操作身份（TR-R06）**：`BudgetLedger` 增加可选同步 `onChange`；`budget-store.ts` 持久化按 owner 的预算快照，日期滚动保留不确定预留；提供 `setTranslationBudgetLimits`、`pendingOwnerBudgetReconciliation`、`reconcileOwnerBudgetUnknown`；跨标签用 Web Locks 串行执行发送段并在锁内重建账本，防止并发超限；结构化 operation `{issuer,scope,sequence}` 持久于批次，恢复复用同一身份，失败重试新序列；已发送未知费用保持待核对，不按 0 结算；不建无限订单历史。
7. **计量口径（TR-R07）**：统一报告同时给出 bytes、KiB（/1024）、kB（/1000）与 gzip 参数；基线比较使用同一 Vite 十进制 kB 公式；不提高构建告警阈值。
