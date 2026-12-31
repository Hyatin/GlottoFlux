# ADR-028 · 执行器请求身份、生命周期取消与费用状态分离

- 状态：接受（Phase II-1C-R，2026-12-31）
- 关联：[ADR-027](0027-unified-service-executor.md)、[PHASE_II_1C_SPECIFICATION](../PHASE_II_1C_SPECIFICATION.md)
- 依据：独立评审 C-R01–C-R04。

## 决策

1. **请求身份与缓存隔离**：执行器为每次请求计算 128 位本地指纹，覆盖用户/工作空间身份、服务 ID/版本/provider/adapter/连接/Endpoint、所选模型版本、提示词与自定义参数、费用配置、能力、语言对、文本/音频引用与输入版本、音频范围、音色/语速、参数及提示/术语版本。指纹与缓存键不含私人正文原文。缓存键按 `(identity, workspace, explicit idempotencyKey)` 或自动键 `(identity, workspace, taskId, fingerprint)` 隔离；不同用户/账户不共享缓存。显式相同幂等键不同指纹、并发不同内容、缓存命中时模型/服务版本变化均返回 `IDEMPOTENCY_CONFLICT`，不复用错误结果。缓存命中前重新检查运行时权限（账户、授权、本地模式、显式同意、付费授权、服务启用、凭据存在/撤销、语言）；有界缓存淘汰后重放由预算账本阻止再次发送并返回明确状态。自动键包含全部影响结果的有效参数。
2. **持久幂等与预算账本**：`BudgetLedger` 保留有界 reservation/receipt 与水位，新增可选 `fingerprint` 与原始 `estimatedMinor`，`reserve` 检测同 ID 指纹冲突并在已有释放/不确定/持有/结算状态时返回明确结果；`lookup` 供执行器判定重复。重复操作在真实发送前终止：已结算且本地缓存/可选 `recoverResult` 可恢复时返回 `duplicate:true`；不可恢复返回 `OPERATION_RESULT_UNAVAILABLE`；持有中返回 `OPERATION_IN_PROGRESS`；发送后成本未知返回 `OPERATION_COST_UNCERTAIN`；已释放返回 `OPERATION_RELEASED`，必须使用新操作身份。请求响应丢失、快照/序列化恢复、回执淘汰、乱序水位、日/月重置与不同执行器共享账本均不触发二次发送。
3. **任务生命周期与取消**：执行器在任何异步等待（凭据读取、排队、预算、限流、重试退避、发送、响应解析、结果提交）之前建立 AbortController 与 active 任务身份；`cancel(taskId)` 覆盖全部阶段。未发送的取消安全释放预占且不调用适配器；发送后取消耗费标记不确定、不缓存成功结果；所有成功/失败/取消/异常路径在 finally 中清理取消监听、控制器、并发槽与活动计数。取消期间的凭据 Promise 用可中止竞态且清理监听。
4. **费用状态严格分离**：`estimatedMinor`（预计）、`reservedMinor`（预占持有）、`confirmedMinor`（确认实际）、`status` 为 `confirmed | estimated_only | uncertain | released`；预计费用绝不直接显示为已确认实际费用。只有供应商回执或显式计量依据 `costReceipt {amountMinor, basis}` 才确认实际；确认免费配置以 `free_profile` 记 0。付费/未知费用发送成功但无回执时：已知估算保持 `estimated_only`，未知估算保持 `uncertain`，账本预占进入 `uncertain` 持有状态（计入预算上限、不可自动释放）并保留有界待核对记录。发送后超时、断网、socket 中断、取消、响应解析/校验失败与业务错误均按不确定处理；发送前明确失败（含本地模式、授权/凭据、配置等预发送错误码）才安全释放。未确认的实际费用不伪造为 0。
5. **预算待核对与用户处理**：`ReservationState` 增加 `uncertain`；`markUncertain`、`pendingUncertain`、`reconcileUncertain`（`not_charged` 释放；`charged` 按实际金额结算）与 `release` 拒绝不确定预占。执行器暴露 `pendingCosts()`/`reconcileCost()`。不确定持有占用 `maxHeld` 有界待核对记录，日/月 rollover 与快照恢复保留；不在自动释放后复用同一预算。仅对确认免费/未知估算且非付费的已发送成功按既有规则处理，付费/未知费用必须显式核对。
6. **供应商幂等与重试边界**：`ServiceAdapter` 新增 `supportsProviderIdempotency`（默认 false）；适配器上下文新增 `onSend`（每次真实发送/重试前同步调用）与 `automaticRetryAllowed`。付费/未知费用请求除非适配器显式声明供应商幂等保证，否则执行器传入 `automaticRetryAllowed=false`，通用 HTTP 适配器禁用自动重试；本地幂等/缓存只保证不重复发送本地请求，不替代供应商外部幂等能力。结果不确定的付费请求禁止自动重发。
