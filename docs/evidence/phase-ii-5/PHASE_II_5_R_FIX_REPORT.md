# Phase II-5-R 独立评审修复报告（TR-R01–TR-R07）

基线：`e275d6010472845610318d8b1de7cd15fc8dae47`，分支 `phase-ii/content-and-direct-services`。私人目录先加入 `.git/info/exclude` 并确认 2 个 EPUB 全部被忽略、未追踪/未暂存；本轮所有自动化与新证据仅使用原创合成内容及回环模拟供应商。

## TR-R01 账户删除与私人数据生命周期（PASS）
- 新增统一注册表 `apps/web/src/private-lifecycle.ts`：`registerPrivateLifecycleHandler`、`abortOwnerInFlight`、`runOwnerLogoutHooks`、`eraseOwnerPrivateData`（逐 handler 重试，失败隔离并保留）、`retryPendingPrivateErasures`（online/focus/启动重试）。
- `cloud.ts` 注册 sessions/services/text/audio/asr/translation/alignment 清理器；删除账户先中止在途，再统一清理；失败写入 `gf-private-erase-pending:<owner>` 并提示；正常登出只中止在途+清 session 凭据，保留允许的本地资料。
- `translation-store.ts` `eraseTranslationData` 先设置 owner tombstone，再清空全部 stores 并尝试删除 IndexedDB；阻塞/失败抛明确 code；tombstone 使迟到响应/写事务抛 `OWNER_ERASED`，不重建数据库；读 API 对已删 owner 返回空。
- 源书删除（`deleteTextBook`）保留衍生译文并标记 `sourceUnavailableAt`，独立导出与 README 路径保留。
- 真实 Chromium（`scripts/translation-reliability-accept.mjs`，`reliability-regression/results.json`）：隔离账户 A/B/guest，合成译文/术语/确认/人工编辑/候选/缓存/undo；在账户 A 慢响应在途时通过真实删除账户 UI 删除，删除后 `GlottoFlux.translation.<A>` 不存在（`exists:false`），1.2s 后迟到响应未重建；guest 文档/片段/术语保持；账户 B 分区存活；正常登出保留 B 的持久数据、仅清 session 凭据。

## TR-R02 跨标签任务所有权与重复请求（PASS）
- 任务头/批次持久化 `executionOwner/executionFence/leaseExpiresAt/heartbeatAt/dispatchState/operation`；`dispatchState`: `not_sent|sent|response_received|committed|outcome_uncertain`。
- `claimTranslationBatch` 校验活动租约、CAS fence；旧执行者/其他 owner 在有效租约期间返回 `TASK_LEASED_BY_OTHER`；`repairTranslationTasks` 只恢复过期租约（或显式 force），观察标签页挂载不会重置有效运行任务；runner 发送前/transport 每次请求前/响应标记/提交前均校验最新 owner+fence+lease；心跳续租。
- 收费/未知费用在发送后无可靠响应（timeout/network 或恢复中断）进入 `OUTCOME_UNCERTAIN`/`waiting_review`，`retryFailedTranslationBatches` 不自动重发；免费可重试失败清除 operation 后以新序列安全恢复。
- 纯逻辑：`tests/translation-reliability.test.ts`（有效租约不可重置、双 owner 阻断、fence 校验、过期恢复、收费 sent 转 uncertain 不重发）。
- 真实 Chromium（`reliability-regression/results.json`）：慢响应期间新标签页挂载工作区，活动任务保持 `processing`、persisted `executionOwner/fence/leaseExpiresAt`，供应商 transport 增量恰为 1（无重复执行）。

## TR-R03 供应商切换重新规划（PASS）
- `replanTranslationTask` 保留已完成批次原始 provenance；对未完成/指定未确认片段按新 provider/service/model/versions/protocol/上下文/术语/批策略重新分批与重算逐片段和批次 reuseKey；支持 `continue_unfinished`、`retranslate_unconfirmed`（保持受保护跳过）、`candidate_compare`（独立任务与 purpose）；切换清除旧授权要求重新授权；界面在用户当前同意下重新绑定新服务授权。
- 单元覆盖 structured→plain（每批 1 段、更新 prompt/params/reuseKey、已完成保留）、模型切换、候选独立任务、受保护跳过；真实 Chromium 翻译验收 429 后切换服务恢复通过。

## TR-R04 授权与实时运行身份（PASS）
- 新增 `TranslationAuthorizationBinding`（owner/workspace/taskId/provider/service/adapter/endpointIdentity/model/language/purpose/book/sourceRevision/selectionFingerprint/fields/context/glossary/prompt/params/protocol/costKind/budget limits/version/expiresAt/revoked）。
- `createTranslationAuthorizationBinding` / `attachTranslationAuthorization` / `revokeTranslationAuthorization` / `validateTranslationAuthorization`；主翻译、重译、候选分别建授权；服务/地址/模型/prompt/参数/协议/费用/范围/上下文/术语/预算变化、撤销/过期、身份登出/切换、localOnly、凭据撤销/缺失、服务禁用均在 claim 后、锁后、每次真实 transport 发送前、恢复重试前实时校验；未授权不触达 transport；UI 提供撤销与重新授权按钮；运行时 `accountActive` 按当前 session 身份判定而非恒 true。
- 单元覆盖全部拒绝码；真实 Chromium 授权在账号删除/切换/后台隔离流程中阻止迟到写入。

## TR-R05 长篇翻译存储复杂度治理（PASS）
- v2 规范化 IndexedDB：`taskHeaders`、`batches`、`batchItems`、`documents`、`segments`、`undo`、`glossaries`、`candidates`、`cache`、`meta`、`authorizations`（保留旧 `tasks` 表用于一次性迁移保护）。
- 单批提交 `commitTranslationBatchAtomic` 只读任务头、当前批次与 items、文档元数据、本批涉及片段（按 key 读取）、写入变更片段/文档 meta/缓存，不读取整本书或整任务；claim/heartbeat/dispatch/fail 只读写头部与单批；列表使用 `listTranslationTaskSummaries` 分页摘要；恢复仅扫描任务头与 processing 索引批次。
- 迁移：`migrateLegacy` 在一个事务中把旧 `tasks` 写入规范化表并记录 `migrationV2`，失败可重试且旧表保留；文档同事务迁移。
- 缓存上限 2000 可释放（`evictTranslationCache`），完成/取消任务提供 `compactCompletedTranslationTask`/`cleanupTranslationTasks`；人工/确认/候选不受普通缓存淘汰；`translationStoreStats` 输出每类 store 的 count 与逻辑字节。
- 性能（`translation-perf-r5.json`）：见 `STORAGE_GOVERNANCE_PERFORMANCE.md`（100/1000/10000 浏览器、100000 纯逻辑、每批读写计数、冷/热恢复、分类字节）。

## TR-R06 持久预算与结构化操作身份（PASS）
- `BudgetLedger` 增加可选 `onChange` 快照回调；`apps/web/src/budget-store.ts` 按 owner 持久化限额/快照、日/月滚动保留 uncertain 预留、`setTranslationBudgetLimits`、`pendingOwnerBudgetReconciliation`、`reconcileOwnerBudgetUnknown`、`withOwnerBudgetLock`（Web Locks 跨标签互斥发送段 + 锁内重建账本）。
- 结构化 `operation`（issuer/scope/sequence）持久于任务头/批次；恢复复用同一序列，失败重试/取消/暂停后新序列；runner 将 operation 传入执行器用于预算预占/幂等；已发送未知费用保持 uncertain 待显式 charged/not_charged 核对；确认费用与预估费用分别展示；不建无限订单历史。
- 单元覆盖 operation 复用/续订/收费 unknown 不重发；真实 Chromium 翻译验收多次任务/恢复/重试通过，避免 OPERATION_ALREADY_CONFIRMED/RESERVATION_RELEASED 误用（修复暂停/等待/重试未清理操作身份的真实缺陷）。
- 真实 Chromium `scripts/translation-sources-accept.mjs`（输出 `translation-sources-r5/`，保留上一轮 `translation-sources/` 证据）：未知费用回环服务在勾选任务级费用授权后仍受 owner 持久预算策略默认 `allowPaid/allowUnknownCost=false` 阻止，恢复后进入 `waiting_budget/PAID_NOT_AUTHORIZED`，供应商调用数不变（零传输）；`mapTranslationServiceError` 改为先识别显式预算/配额错误码（含 `PAID_NOT_AUTHORIZED`），使其以预算等待而非授权等待呈现。

## TR-R07 构建与性能口径（PASS）
- `scripts/ui-size-perf.mjs` 输出 bytes、KiB（/1024）、kB（/1000）与 gzip 字段，并分别报告 player chunk、初始入口依赖、首次网络传输、异步分包、重复导航请求、Controller/AudioContext/计时器/监听器；不提高告警阈值。见 `ui-build-perf-r5.json` 与 `STORAGE_GOVERNANCE_PERFORMANCE.md`。

## 说明
- 原始 TR-R 独立评审复现记录为修复前基准（外部评审提供的 10/11/12 租约复现、structured 3 句切 plain、账户删除缺少 eraseTranslationData、授权布尔状态）；本轮新增回归 `tests/translation-reliability.test.ts`、`tests/translation-protocol.test.ts`、`tests/translation.test.ts` 与真实 Chromium `scripts/translation-reliability-accept.mjs` 固定这些行为并全部 PASS。
