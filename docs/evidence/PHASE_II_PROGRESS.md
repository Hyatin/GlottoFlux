# Phase II 工程进度记录

起点 `e49e7e3cd9964725d5e31c0455820fc14b137d3d`，分支 `phase-ii/content-and-direct-services`。

## 2026-12-31 · 最终里程碑（II-0 + II-1A 完成，停止等待验收）

- 当前阶段：Phase II-0 与 Phase II-1A 已完成并提交；未进入 II-1B、Phase III 或部署。
- 里程碑提交：
  - `ef21fd9` Implement Phase II-0 multi-source contracts, track binding and governance logic
  - `9a4d5e5` Add Phase II-1A provider research, direct-access probe and evidence
- 已完成模块：
  - `packages/contracts/src/sources.ts`：多源不可变原始/派生资产、来源链、时间基、对齐状态、时间映射与 `SourceGraph` 校验；无稿音频禁止伪造语义锚点。
  - `packages/contracts/src/profiles.ts`：AI Service / Processing / Playback 三类独立配置及校验边界。
  - `packages/contracts/src/processing.ts`：渐进处理窗口、章节可用性、产物指纹与复用键输入契约。
  - `packages/contracts/src/governance.ts`：外发授权、预算限制、分享资源/许可/依赖、扩展边界契约。
  - `packages/contracts/src/timeline.ts`：显式章节参考轨解析、确定性音轨/媒体资产选择（禁止按数组顺序或跨轨拼接）。
  - `packages/contracts/src/model.ts` / `validation.ts` / `session.ts`：可选 `referenceTracks`、`sourceGraph`、selector 显式 `trackVersion`/`media` 与 `Book` 扩展，保持旧包兼容。
  - `packages/application/src/axis.ts`：参考轴与调度共用选轨逻辑；缺口/歧义/版本不符/不可信切点降级为语义位置。
  - `packages/application/src/retarget.ts`：换轨/换声保留兼容书位并清除失效媒体偏移。
  - `packages/application/src/processing.ts`：窗口暂停/取消/恢复/失败、原子发布与旧版本结果拒收、复用与局部失效计划、播放策略变更零生成调用。
  - `packages/application/src/budget.ts`：同步预算预占/结算/释放/撤销、重复请求幂等、零预算拒绝未知费用、禁止自动付费、授权范围校验、精确服务路由不回退。
  - `packages/application/src/sharing.ts`：白名单导出、私有字段/密钥剥离与拒绝、权利/许可/依赖兼容性与撤回校验。
  - `packages/application/src/boundaries.ts`：浏览器扩展/本地助手逐调用同意与权限边界。
  - `packages/application/src/alignment.ts`：语义区间到媒体时间的可信/近似/未映射解析与无稿媒体定位书签。
  - `packages/application/src/direct.ts`：II-1A 免费直连纯客户端编排（分段、UTF-8 限制、配额预检、429 等待、有限重试、恢复缺口、幂等落库、撤销检查、禁止自动付费与回退）及 MyMemory 适配器。
  - `apps/web/src/reference.ts` / `apps/web/src/refine.tsx`：接入显式参考轨轴；步骤音轨与参考轴不同时界面提示。
  - `scripts/direct-probe.mjs`：默认离线的真实浏览器公开样例探针。
- 已通过测试（最终实测）：`npm run lint`、`npm run typecheck`、`npm test -- --maxWorkers=1`（17 文件、201 项，其中原 155 项全部保留通过，新增 46 项）、`npm run build`、`npm run test:browser -- smoke`（Chromium 156.0.8078.159，PASS）、`git diff --check`。
- 真实服务证据：`docs/evidence/PHASE_II_1A.md`。干净 Chromium 156 对 MyMemory 公开 GET 的 6 条原创短句/双章短样全部 HTTP 200、CORS 可读、171 字符/187 字节、0 费用。MyMemory 条款长期保存片段、禁止一次多段落与未经同意转售；500k 字符约需 ≥100 配额日。Google Cloud / Microsoft / DeepL 需密钥；LibreTranslate 官方托管需 API key；Chrome 内置 Translator 检测为 `downloadable` 未下载验证。**符合要求的免费客户端直连长文门禁保持 BLOCKED。**
- 失败记录：修正 `first()` 对 `representationVersion` 不匹配的失败分类兼容旧断言；修正分段空白字符保留、多源测试夹具摘要格式与模拟长篇测试条件；探针默认路径缺失 Playwright 浏览器，改用 `/usr/bin/chromium`。
- 现有阻塞：免费客户端直连满足“免密钥/免费/授权/长文”的完整门禁 BLOCKED（仅 MyMemory 短句技术可行且有条款风险）；D07 产品链路与 D04 真实跨日/429 留待 II-1C；FR40、真机、听感门禁继续未完成。
- 下一项具体操作（需所有者/评审授权）：审阅 II-0/II-1A 交付；决定是否就 MyMemory 集成许可或其他授权免费候选推进；II-1C 前保持门禁不降低。
