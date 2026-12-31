# Phase II 工程进度记录

起点 `e49e7e3cd9964725d5e31c0455820fc14b137d3d`，分支 `phase-ii/content-and-direct-services`。

## 2026-12-31 · II-1B 与第三轮评审修复里程碑（完成，停止等待独立评审）

- 当前阶段：R3-01–R3-04 修复与 Phase II-1B AI 服务中心交付完成；未进入 II-1C、II-2、Phase III 或部署。
- 基准提交：`bc0331c71adb4ff45402d34eaa3e5a44885a982e`
- 提交：
  - `5ccd04f` Fix third-round review findings R3-01 to R3-04
  - `51a598d` Implement Phase II-1B service center domain, adapters and credentials
  - `5f52623` Add AI Service Center web UI, local persistence and browser acceptance
  - 文档提交见 Git 历史。
- 已完成：
  - **R3-01**：付费/可能收费预算请求强制结构化 `operation {issuer,scope,sequence}`，否则 `OPERATION_IDENTITY_REQUIRED`；免费旧接口保留兼容；129 笔付费结构化重放拒绝。
  - **R3-02**：最终同步核验移到调用者真实发送位置（所有 await/微任务后），覆盖授权有效期/撤销/取消/本地/禁用/身份版本/范围/限流；嵌套微任务复现通过。
  - **R3-03**：预占后最终核验失败释放一次（handle 优先/`releaseBudget`），abort 零发送；已发送失败不释放；禁止重复预占/错误释放。
  - **R3-04**：`quotaUncertain`/`quotaUncertainSegments`/`reconciledMinor` 保留与快照校验；默认阻塞自动恢复；确定免费无配额自动恢复；有限免费额度保守计量或显式核对；付费需用户确认+费用对账。
  - **II-1B 领域/契约**：扩展 `AiServiceProfile` 可选生命周期字段；新增 `ServiceCenterState`、`ServiceHealth`、`ServiceError`、导出白名单、能力独立请求/结果与 `ServiceAdapter` 端口。
  - **II-1B 应用**：版本化服务 CRUD、复制（不复制凭据）、禁用/默认/模型/健康单条有界、删除影响与无静默替换、任务绑定捕获、导入禁用远端、本地测试/MyMemory 受限/浏览器原生检测/OpenAI 兼容/自定义 Endpoint/LibreTranslate 自托管适配器、错误标准化与费用估算、本机凭据 vault/redact。
  - **II-1B Web UI**：独立 `#services` AI 服务中心导航；添加/编辑/复制/删除/启停/默认/能力与来源筛选/模型/Endpoint/费用额度/凭据/高级参数/测试连接/本地模式/导出导入；浅深主题、中英文、移动适配；全局播放宿主保持单实例。
  - **验证**：`npm run lint`、`typecheck`、`npm test -- --maxWorkers=1`（21 文件 274 项：原 252 项保留，其中 1 项付费预算旧断言按 R3-01 明确修订；新增 R3 9 项 + 服务中心 13 项）、`npm run build`（player JS 281.97 kB/gzip 91.97 kB）、`git diff --check`、`node scripts/direct-probe.mjs --self-test` SELF TEST PASS、`npm run test:browser -- smoke` PASS、`npm run test:services` PASS（Chromium 156.0.8078.159，10 张截图，F-B 播放中 3 次进出服务中心，单 mount/controller，零第三方请求，零凭据泄漏）。
- 原始失败证据：基准 `bc0331c` 运行 `tests/review-fixes-3.test.ts` 4 项全部失败（`/tmp/gf-review3-before.log`）；首次浏览器验收与服务中心单元测试失败及修复见 `docs/evidence/PHASE_II_1B.md`。
- 现有阻塞/未完成：真实付费/公共供应商接入与密钥实测、浏览器原生翻译执行、D07 完整任务链路、账户切换浏览器 E2E、凭据加密评估、长篇免费直连仍 BLOCKED；这些留待 II-1C 及所有者授权。
- 下一项具体操作：等待项目所有者与独立架构评审验收 II-1B；不得自行进入 II-1C/II-2/Phase III。
