# Phase II 工程进度记录

起点 `e49e7e3cd9964725d5e31c0455820fc14b137d3d`，分支 `phase-ii/content-and-direct-services`。

## 2026-12-31 · 第二轮评审修复里程碑（II-0-R2 / II-1A-R2 完成，停止等待新一轮评审）

- 当前阶段：第二轮独立评审 RR01–RR04 修复完成并提交；未进入 II-1B、Phase III 或部署。
- 基准提交：`c1aa7fe417a893a38544c7600fbc6bdff6dd4197`
- 修复提交：
  - `ad67cbe` Fix second-round review findings RR01-RR04
  - 本轮文档提交见 Git 历史。
- 已完成模块：
  - RR01 `packages/contracts/src/processing.ts` / `packages/application/src/processing.ts`：按阶段独立可信产物覆盖、必需/可选阶段与跳过条件、可信既有资源（原声/原文/已有译文/对齐）免重复生成、`verifiedCoverage` 全局语义修订为必需阶段覆盖交集、部分/互补/部分 TTS 不误判完成、阶段计数不独立决定完成、旧快照兼容不采信旧覆盖、按实际资源启用播放能力。
  - RR02 `packages/application/src/budget.ts`：有界单调操作水位 + 有限乱序窗口（`maxHeld=1024`、`maxReceipts=128`、`maxWatermarkKeys=128`、`maxOutOfOrder=256`），旧请求完整重放拒绝、跨日/月/恢复保留水位、快照损坏水位严格拒绝、未知外部费用必须实际结算不得视为 0，区分本地累计/外部计费/未知结果/外部幂等支持。
  - RR03 `packages/application/src/direct.ts`：取消不同原文相同译文硬失败；合理短重复允许继续，可疑重复标记 `needs_review`，连续大量异常重复安全暂停 `REVIEW` 并支持显式确认；保留业务/格式/空白/非法响应失败检测；按允许规则修订旧测试断言并保留原始记录与依据。
  - RR04 `direct.ts`：异步守卫/等待后同步最终核验（授权有效期/撤销/取消/本地模式/服务启用/范围/服务配置身份/限流期限/授权版本）；纯 `authorize` 与一次性副作用 `reserveBudget` 分离；迟到响应标记未知配额并停止后续发送。
- 原始失败证据：基准 `c1aa7fe` 上 4 项独立复现全部失败（RR01 complete 误判、RR02 累计 130、RR03 `REPEATED_TRANSLATION`、RR04 transport 调用 1 次），详见 `docs/evidence/PHASE_II_0_REVIEW_2.md`；旧日志保留于 `/tmp/gf-review2-before.log`。
- 已通过测试（最终实测）：`npm run lint`、`npm run typecheck`、`npm test -- --maxWorkers=1`（19 文件、252 项：原 231 项保留含 1 项按 RR03 修订的旧错误规则断言 + 新增 `tests/review-fixes-2.test.ts` 21 项）、`npm run build`（player JS 203.92 kB / gzip 68.33 kB）、`git diff --check`、`node scripts/direct-probe.mjs --self-test`（SELF TEST PASS）、`node scripts/direct-probe.mjs`（NOT RUN 默认离线）、`npm run test:browser -- smoke`（Chromium 156.0.8078.159，PASS）。
- 剩余限制：不透明无序 ID 需使用结构化 `operation` 才具备淘汰后重放保护；供应商不支持幂等时外部扣费无法保证恰好一次；合理重复阈值为启发式，人工质量复核未运行；真实免费直连长文门禁仍 BLOCKED。
- 下一项具体操作（需所有者/新一轮独立评审授权）：等待新一轮独立架构评审；不得自行进入 II-1B。
