# Phase II-1C-R 独立评审修复证据

- 基准：`0f550516ed2eba10f02fdf3ee3b421d126f99d2a`（分支 `phase-ii/content-and-direct-services`）
- 日期：2026-12-31
- 范围：C-R01–C-R04 及相邻审计/Chromium 回归；未进入 II-3、Phase III，未合并 main、未 force push、未部署、未调用真实付费/外部供应商。

## 1. 原始失败证据（未修改基准）

新增 `tests/review-fixes-5.test.ts` 后在基准运行，5 项全部失败，日志 `docs/evidence/if3/review5-baseline-failures.log`：

| 编号 | 基线实际 | 修复后 |
|---|---|---|
| C-R01 | 快照恢复 + 新执行器重放付费操作，adapter `calls=2` | `calls=1`，返回 `OPERATION_RESULT_UNAVAILABLE`/`OPERATION_COST_UNCERTAIN` 等明确状态，不再发送 |
| C-R02 | 凭据 Promise 期间取消仍 `adapter.calls=1` | `adapter.calls=0`，`CANCELLED` |
| C-R03 | 同幂等键不同文本返回第一次缓存 `ok:true` | `IDEMPOTENCY_CONFLICT`，adapter 仍 1 次 |
| C-R04 | 付费无回执成功报告 `chargedMinor=10` 为确认；发送后失败预占 `released` | `estimated_only/uncertain`，`confirmedMinor:null`；账本保留 `uncertain` 持有待核对 |
| C-R04（自由/未知 cost 旧断言） | `tests/ii-1c.test.ts` 旧断言按旧规则期望 estimated=charged / unknown 自动释放 | 旧断言首次失败日志 `docs/evidence/if3/review5-old-cost-assertions.log`；按 ADR-028 明确修订为 `confirmed(free_profile)`、`estimated_only` + 显式 reconcile、`uncertain` 有界持有；旧 274 项断言保持不变 |

详细覆盖测试：`tests/review-fixes-5.test.ts`（5 项）+ `tests/review-fixes-5-coverage.test.ts`（22 项）。覆盖矩阵：新执行器恢复、序列化恢复、并发同请求合并、不同执行器共享账本、结算回执淘汰、乱序水位、请求响应丢失、已发送未知费用、日/月预算重置、取消与重试竞争、凭据读取/排队/退避/传输/解析/异常取消、清理 activeCount/并发槽、全部请求身份/幂等冲突项、权限撤销缓存访问、有界缓存淘汰、自动键参数、供应商回执/显式计量、付费自动重试禁用（假适配器 + 真实 OpenAI 适配器 HTTP 一次）、`pendingCosts/reconcileCost`、有界 uncertain 持有。

## 2. 关键实现

- `packages/application/src/executor.ts`：任务生命周期前置；可中止凭据竞态；128 位请求指纹（仅哈希，不含正文）；按身份/工作空间隔离缓存/在途合并/自动键；缓存命中前 preflight + 运行时权限重检；`automaticRetryAllowed` 与 `onSend`；费用状态 `confirmed/estimated_only/uncertain/released` 与 `estimatedMinor/reservedMinor/confirmedMinor`；`pendingCosts/reconcileCost`；`recoverResult` 可选恢复；finally 全路径清理。
- `packages/application/src/budget.ts`：`ReservationState` 新增 `uncertain`；`fingerprint`/原始 `estimatedMinor`；`lookup`/`markUncertain`/`pendingUncertain`/`reconcileUncertain`；`release` 拒绝 uncertain；快照兼容旧结构；结算 receipt 保留原始估算与指纹。
- `packages/contracts/src/service-center.ts`：`ServiceCostReceipt`；`AdapterContext.onSend/automaticRetryAllowed`；`ServiceAdapter.supportsProviderIdempotency`。
- `packages/application/src/service-adapters.ts`：真实发送前 `onSend`；`automaticRetryAllowed=false` 时仅 1 次尝试；新增幂等/费用/预算错误码规范化。
- `apps/web/src/services.tsx`：并发版本变化导致健康记录服务版本不存在时显示 `SERVICE_VERSION_CHANGED` 而非静默丢失。
- `apps/web/src/service-lab.tsx`：Lab 展示 confirmed/estimated_only/uncertain/released 与待核对原因，不把估算显示为已结算实际。

## 3. 相邻审计与 Chromium 回归

- 既有 B-R01–B-R06、RR01–RR04、R3-01–R3-04 及全部既有测试保持通过。
- `npm run test:services`（真实 Chromium 156.0.8078.159 + 隔离本地 HTTP 模拟供应商）PASS：新增真实交互回归：
  1. 标签页 A 进入 429 `Retry-After: 2` 退避，标签页 B 开启完全本地模式 → 退避结束模拟供应商只收到 1 次 `/translate`，A 显示 `LOCAL_ONLY_BLOCKED`；关闭本地模式恢复。
  2. 标签页 A 连接测试进入 429 退避，标签页 B 凭据管理显式解除并删除共享凭据 → 退避结束只收到 1 次 `/models`，A 显示 `SERVICE_VERSION_CHANGED`（配置版本已变）且未重发。
  3. 取消按钮在 429 退避期间点击 → 仅 1 次 `/translate`，后续 2.3s 无第二次请求，状态 cancelled。
  4. 账户登录后发起在途 `/translate` 请求并退出登录 → 页面卸载中止，2s 后模拟供应商仅 1 次请求；会话凭据清空。
- 零第三方请求、零凭据泄漏；`if2c/results.json` 与 `if2c/` 截图更新（16 张，未覆盖旧里程碑 `if2` 外已有截图的含义；`if2c` 为 II-1C 起证据目录）。
- 既有 Chromium 回归：`npm run test:browser -- smoke`、`npm run test:account`、`npm run test:services` 在最终集成验证中复跑（见 Phase II-2 最终报告与最终命令表；本轮提交前已重跑 lint/typecheck/单测/build/diff/probe 与 services）。

## 4. 本轮验证结果

- `npm run lint` PASS
- `npm run typecheck` PASS
- `npm test -- --maxWorkers=1` PASS：25 文件 / 338 项（原 311 + review-fixes-5 5 + coverage 22），约 18.9s
- `npm run build` PASS
- `git diff --check` PASS
- `node scripts/direct-probe.mjs --self-test` → `SELF TEST PASS`
- `npm run test:services` PASS（最新架构与新增回归，16 张截图；dialog 16）

## 5. 语义与限制说明

- **本地幂等 vs 供应商幂等**：本执行器缓存/账本只保证本地不重复发送；适配器 `Idempotency-Key` 请求头不表示供应商保证幂等。`supportsProviderIdempotency` 默认 false，付费/未知费用请求默认禁止自动重试；只有适配器显式声明支持才允许自动重试。
- **费用确认**：当前适配器均未返回供应商真实回执，付费/未知费用成功会进入 `estimated_only`/`uncertain` 待核对状态；这是有意保守行为，不把估算冒充实际。只有返回 `costReceipt` 或显式计量依据的适配器/测试路径才 `confirmed`。用户可通过 `pendingCosts/reconcileCost` 以 `not_charged` 释放或 `charged` 按实际金额结算；UI 目前仅在 Lab 显示费用状态并保留待核对提示，完整待核对管理面板留待后续阶段，不阻塞本地不重发保证。
- **真实外部调用**：本轮所有 HTTP 验证均针对隔离本地模拟服务，未调用任何真实外部/收费供应商，未读取用户密钥。
- **未单独自动化**：取消瞬间与预算预占同步竞态由单线程同步预占/立即取消检查与单元测试覆盖；跨标签页重试退避、凭据删除、账户登出与本地模式切换已由真实 Chromium 覆盖。
