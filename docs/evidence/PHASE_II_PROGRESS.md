# Phase II 工程进度记录

起点 `e49e7e3cd9964725d5e31c0455820fc14b137d3d`，分支 `phase-ii/content-and-direct-services`。

## 2026-12-31 · 评审修复里程碑（II-0-R / II-1A-R 完成，停止等待新一轮评审）

- 当前阶段：独立评审 R01–R06 修复完成并提交；未进入 II-1B、Phase III 或部署。
- 基准提交：`714519ff9b7c6639156919ace9c181487d13c9e6`
- 修复提交：
  - `efb2a54` Fix Phase II review findings R01-R06
  - 本进度与评审报告文档提交见 Git 历史。
- 已完成模块：
  - R01 `packages/application/src/direct.ts`：任务身份 `TaskIdentity` + 逐片段 `inputKey`，不同任务身份不继承旧结果，单句修改局部失效，片段重排按身份复用，重复 segment id 拒绝，损坏旧任务 `CORRUPT_TASK` 零请求拒收。
  - R02 `direct.ts`：每次发送前（`beforeRequest` 前后、重试/恢复/等待结束）重新校验取消、授权过期/撤销/提供商/目的/范围、本地模式、服务禁用、预算守卫与限流期限；异步回调后再次校验；传输中取消迟到结果不落库。
  - R03 `direct.ts`：恢复继承并强制 `resumeAfterMs`；支持秒数/HTTP-date `Retry-After`；新增有界 `RateLimitStore` 跨任务共享供应商限制；等待期间可取消。
  - R04 `packages/contracts/src/processing.ts` / `packages/application/src/processing.ts`：空产物拒绝、逐产物契约/来源/版本/语言/对齐/依赖校验、多产物联合覆盖、部分覆盖仅确认真实范围、`verifiedCoverage`/`verificationPending`/`languages`、`advanceStage`/`recordCompletedRange` 不再绕过完整性、原子失败。
  - R05 `packages/application/src/budget.ts`：held/终态回执分离且有界（默认 1024/128）、`schemaVersion` 快照、严格损坏快照校验、日/月边界 `rollover`、恢复后不可重复结算；10k/100k 循环快照有界。
  - R06 `direct.ts` / `scripts/direct-probe.mjs`：严格 MyMemory 业务状态/结构/错误/空白/超长/错误语言/重复文本判定；`assessTranslation` 区分自动通过与待人工复核，不伪造准确率；探针分列技术连通与质量、默认离线、新增 `--self-test`；未重新消耗公共额度，旧 6 次真实证据保留。
  - 综合审计：手工修订自动失效保护、文本修订根范围收窄、迟到结果、跨 provider 授权隔离、损坏快照、Map 有界性复核。
- 已通过测试（最终实测）：`npm run lint`、`npm run typecheck`、`npm test -- --maxWorkers=1`（18 文件、231 项，其中原 201 项全部保留通过，新增 `tests/review-fixes.test.ts` 30 项，含 R01–R04 原始 7 项失败复现用例）、`npm run build`、`npm run test:browser -- smoke`（Chromium 156.0.8078.159，PASS）、`git diff --check`、`node scripts/direct-probe.mjs`（NOT RUN）、`node scripts/direct-probe.mjs --self-test`（SELF TEST PASS）。
- 原始失败证据：修复前基准 `714519f` 运行 R01–R04 7 项回归全部失败，详见 `docs/evidence/PHASE_II_0_REVIEW.md`。
- 现有阻塞：未变化——符合要求的免费客户端直连长文门禁保持 BLOCKED；D07 产品链路、真实 429/跨日恢复、FR40、真机、听感继续未完成。
- 下一项具体操作（需所有者/新一轮独立评审授权）：等待新一轮独立架构评审；不得自行进入 II-1B。
