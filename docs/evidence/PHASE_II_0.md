# Phase II-0 实施证据 · 多源内容契约与治理逻辑

- 基线：`e49e7e3cd9964725d5e31c0455820fc14b137d3d`
- 分支：`phase-ii/content-and-direct-services`
- 日期：2026-12-31
- 范围：Phase II-0 契约、纯逻辑、单元测试与受影响浏览器冒烟回归。未进入 II-1B、Phase III 或任何部署。

## 1. 实施结论

Phase II-0 要求的版本化契约、纯函数与负例测试已实现并可运行。旧的 v1 内容包（F-A / F-A-phrase / F-A-unaligned / F-A、F-B 语音包）继续通过原有校验与回归。播放器调度与界面参考轴现在共享显式选轨与显式媒体资产选择逻辑，禁止按数组顺序选资产或跨轨拼接时长。

本阶段没有伪造未实现能力：真实 ASR/翻译/TTS 生产导入、服务中心 UI、社区后端、流式大文件解码仍然未实现，并已在局限中列明。

## 2. 契约与模块

### 2.1 版本化内容来源与派生

- `packages/contracts/src/sources.ts`
  - `SourceAssetKind`：text / audio / subtitle / bilingual_text / video_track / processed_package。
  - `ContentSourceAsset`：不可变原始与派生资产，含版本、摘要、来源、权利引用、媒体时间基；`lineage` 记录 import / asr / human_revision / translation / auxiliary / synthesis / alignment / vad / segmentation 的输入版本与处理器身份（不含凭据）。
  - 校验：派生来源必须有输入且摘要一致、禁止环；原始导入不得有输入；媒体来源必须带媒体信息；非媒体来源禁止媒体字段；时间基唯一。
  - `AlignmentRecord`：半开语义 ordinal ↔ 媒体毫秒；状态含 trusted / approximate / audio_only / text_only / ambiguous / unalignable / user_confirmed；**audio_only 出现任何语义点即 `FABRICATED_SEMANTIC_ANCHOR`**；非可信状态禁止携带锚点。
  - `TimeMapping`：独立原始/派生时间基映射，支持 exact / stretch / inserted / removed，校验时长与重叠。
  - `SourceTrack`：同语言多真人/合成音轨、多语言轨道选择。
- `packages/application/src/alignment.ts`
  - `resolveSemanticMedia`：只有 trusted/user_confirmed 的完整起止点产生 exact；approximate 只给 hint；audio_only/text_only/ambiguous/unalignable 一律 unmapped，不推断故事进度。
  - `createMediaBookmark`：无稿音频仅保存精确媒体位置（timeBaseId + mediaMs），不含语义进度字段。

### 2.2 参考轨显式绑定、换序与换声

- `packages/contracts/src/model.ts` / `validation.ts`
  - 可选 `referenceTracks`（章节 → 目标音轨 ID/版本 + 语义内容版本）与可选 `sourceGraph`，旧包无需字段。
  - Selector 新增可选 `trackVersion` 与 `media {assetId,assetVersion}`；`safePolicy` 要求同步策略中这些标识为不透明本机 ID，避免私人内容标识上传。
- `packages/contracts/src/timeline.ts`
  - `resolveReferenceTrack` / `resolveSelectorTrack` / `matchRepresentations` / `selectAssetForRepresentation`。
  - 多目标轨无章节绑定时返回 `AMBIGUOUS_REFERENCE_TRACK`；同表示多资产未显式选择时返回 `AMBIGUOUS_MEDIA`；绝不按数组顺序挑选或拼接。
- `packages/core/src/plan.ts` 的 `first()` 与 `packages/application/src/axis.ts` 的 `referenceAxis()` 共用上述函数；旧的 `representationVersion` 失败分类与既有错误码保持兼容。
- `apps/web/src/reference.ts` 接入新参考轴；`apps/web/src/refine.tsx` 在播放步骤音轨与章节参考轴不同时显示提示。
- `packages/application/src/retarget.ts`：换轨/换声保留同语义范围/书位，媒体身份或时间切片不同则清除旧偏移；完全相同媒体保留偏移。

### 2.3 三套配置、渐进处理与失效

- `packages/contracts/src/profiles.ts`
  - `AiServiceProfile`（服务实例、能力、模型、连接方式、本地凭据引用、费用/额度、限制、许可）；禁止 `apiKey` 等明文字段；endpointHost 仅主机名校验。
  - `ProcessingProfile`（语言对、步骤能力、服务引用、提示词/术语/音色引用、上下文、预算）。
  - `PlaybackProfile`（仅播放策略 Policy）。
  - 三者各自 allowlist 校验，跨类字段一律 `UNKNOWN_FIELD`。
- `packages/contracts/src/processing.ts` + `packages/application/src/processing.ts`
  - `ProcessingWindow` 状态机：queued/running/paused/cancelled/partial/complete/failed；暂停、恢复、取消、阶段推进、部分失败保留已完成范围；阶段单位校验。
  - `chapterAvailability`：原始音频可听独立于转写/翻译/合成；缺稿音频 `originalAudioPlayable=true`，其余能力保持 false 并带失败原因。
  - `reuseKey`：覆盖输入版本/范围、语言对、上下文、算法、处理器、参数/提示词/术语/音色/模型与配置版本；**明确拒绝播放速率/分组等播放字段**（allowlisted validator）。
  - `planInvalidation`：播放配置变化 → 0 失效、0 自动生成调用；修改某段译文只使该范围译文及其传递依赖（译音/辅助）失效，其他范围保留；换声只使对应音色语音失效；文本修订不影响原始音频资产；人工修订默认受保护。
  - `acceptProcessingResult`：旧窗口版本/旧任务/配置版本/输入版本/范围/产物归属不匹配均拒收且窗口不变；通过后原子合并完成范围并递增窗口版本。
  - `reuseArtifact`：仅在 reuseKey 与状态 ready 完全一致时复用。

### 2.4 预算、授权、分享与边界

- `packages/application/src/budget.ts`
  - `BudgetLedger`：同步 `reserve`，并发请求不会超占；支持 book/day/month 上限、持有/结算/释放/撤销、结算超限拒绝、重复 reservation id 幂等不重复占用；未知费用在零预算时 `ZERO_BUDGET_UNKNOWN_COST`，不允许未知费用时 `UNKNOWN_COST_NOT_ALLOWED`；付费服务未授权 `PAID_NOT_AUTHORIZED`。
  - `authorizeOutbound`：逐次校验授权版本、撤销、过期、目的、服务实例/版本/提供者、书籍、语言对、字段白名单与范围；任何越权返回明确错误码。
  - `resolveServiceRoute`：只解析精确指定的服务实例版本，缺能力/缺凭据/缺失即失败，**不自动回退到其他服务**。
  - `assertFreeProfile`：默认拒绝 metered/unknown 成本。
- `packages/contracts/src/governance.ts` + `packages/application/src/sharing.ts`
  - 社区资源契约含版本、许可、权利、来源、依赖、兼容性与撤回状态。
  - `buildShareExport`：白名单复制；丢弃未列入字段；禁止把私有字段/凭据名放入白名单；递归拒绝嵌套私有键；无许可/不可再分发/权利缺失/许可不匹配阻止发布；依赖必须已许可、可再分发、兼容且字段受控；返回归属署名。
  - `withdrawResource` / `checkShareCompatibility`：撤回与客户端/内容模式兼容校验。
- `packages/contracts/src/governance.ts` + `packages/application/src/boundaries.ts`
  - 未来浏览器扩展/本地助手最小权限清单；每次调用显式同意、权限、输入大小、请求来源主机校验。

## 3. 测试证据

新增 4 个测试文件：

- `tests/sources.test.ts`（13 项）：无稿音频、伪造锚点拒绝、来源链/环/摘要、三时间映射、多语言多音轨、旧包兼容与参考轨绑定校验、渐进窗口/暂停/取消/恢复/部分失败、原子发布旧结果拒收、复用与局部失效、无稿媒体书签与可信/近似/未映射解析。
- `tests/axis.test.ts`（8 项）：章节显式参考轨绑定与调度一致性、数组逆序不变、显式覆盖/错版本/错章节、**同一文本+两个不同长度原声+合成资产换序不复用/不拼接**、缺资产缺口降级语义位置、不可信切点不进入轴且调度阻塞、跨轨不拼接、换声保留书位并清除偏移。
- `tests/profiles.test.ts`（14 项）：三类配置校验与跨类字段拒绝、精确服务路由不回退、禁止自动付费/未知成本、并发预算预占/结算/释放/撤销/重复幂等、零预算未知费用拒绝、授权范围/撤销/过期/越权、分享白名单/私有字段/密钥/依赖许可/撤回兼容、扩展边界同意与权限。
- `tests/direct.test.ts`（11 项）：句界分段保留全部字符、UTF-8 500 字节限制、超额片段报错、MyMemory GET 构造无凭据与严格响应解析、直接翻译/幂等恢复/配额预检/429 Retry-After/有界重试/暂停恢复/断网缺口恢复/取消/授权撤销与过期/付费拦截/非法端点与凭据头/失败响应、模拟双章长篇恢复与限额。

实际命令结果（本轮，单 worker）：

```text
npm run lint                         PASS
npm run typecheck                    PASS
npm test -- --maxWorkers=1           17 files, 201 tests passed（原 155 项全部保留通过）
npm run build                        PASS（player JS 203.61 kB / gzip 68.15 kB）
npm run test:browser -- smoke        PASS（Chromium 156.0.8078.159，first boundary 1 playing，reload ok）
git diff --check                     PASS
```

## 4. 兼容性与已知局限

- 旧 v1 `.gflux`/book.json 的校验、调度、精听、会话 v2、账户同步边界测试全部保持通过。
- 新 manifest 可选字段只追加；旧客户端忽略未知字段需升级，未改写旧包。
- 本阶段交付的是可执行契约与纯逻辑，不包含：真实 ASR/翻译/TTS 服务中心、生产导入 UI、社区后端、大文件范围解码、II-1C 产品链路。对应真实能力仍 NOT RUN。
- 播放器界面仅在参考轴与步骤音轨不同的罕见情形新增提示文案，浏览器 smoke 已通过；未重跑全部视觉截图。
- 模拟适配器测试不代表真实供应商质量或额度验收；真实结果见 `PHASE_II_1A.md`。

## 5. 修改文件

契约：`packages/contracts/src/{guards,sources,profiles,processing,governance,timeline,model,validation,session,stamp,index}.ts`
应用：`packages/application/src/{axis,floor,retarget,processing,budget,sharing,boundaries,direct,alignment,index}.ts`
核心：`packages/core/src/plan.ts`
Web：`apps/web/src/{reference.ts,refine.tsx}`
测试：`tests/{sources,axis,profiles,direct}.test.ts`
探针：`scripts/direct-probe.mjs`
证据：`docs/evidence/{PHASE_II_PROGRESS.md,PHASE_II_0.md,PHASE_II_1A.md}`
