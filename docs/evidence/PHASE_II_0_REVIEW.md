# Phase II-0-R / II-1A-R 独立评审修复报告

- 基准提交：`714519ff9b7c6639156919ace9c181487d13c9e6`
- 分支：`phase-ii/content-and-direct-services`
- 修复提交：`efb2a54`（代码与测试）
- 日期：2026-12-31
- 范围：R01–R04 原始失败复现与修复、R05 预算账本有界性、R06 翻译成功判定与探针真实性、相邻模块综合审计、专项回归测试。未进入 II-1B/Phase III，未部署、未合并 main、未 force push。

## 1. 原始失败复现（未修改代码）

使用基准 `714519f` 原代码新增 `tests/review-fixes.test.ts` 中 R01–R04 的 7 项回归测试，真实运行结果（完整日志保留在本次会话 `/tmp/gf-review-r01-r04-before.log`）：

```text
Test Files  1 failed (1)
Tests       7 failed (7)
```

| 编号 | 原始失败断言 | 复现结果 |
|---|---|---|
| R01-1 | 修改片段文本保留 segment id，用 previous task 恢复 | 第二次 `requests=0`（期望 1），复用旧译文 |
| R01-2 | 修改 contentVersionId cv1→cv2 并更新授权/输入范围 | `requests=0`（期望 1），复用旧译文 |
| R02-1 | 授权 `expiresAtMs=500`，首次 429 `Retry-After: 1`，等待推进时钟到 1000 | 仍发送第二次请求 `calls=2`（期望 1） |
| R02-2 | `beforeRequest` 异步回调中撤销授权 | 仍发送请求 `calls=1`（期望 0） |
| R03-1 | 429 `Retry-After: 60` 记录 `resumeAfterMs=60000`，时钟仍为 0 时立即恢复 | 立即再次请求 `calls=1`（期望 0） |
| R04-1 | `result.artifacts=[]` | `acceptProcessingResult` 返回 `ok=true`（期望 false） |
| R04-2 | `result.range=[0,2)` 仅返回覆盖 `[0,1)` 的 artifact | `completedRanges` 被记为 `[0,2)`（期望仅 `[0,1)`） |

R05 独立调查：`BudgetLedger.#reservations` 为单一 Map，`settle`/`release` 只把状态改成 `settled`/`released` 而永不移除，`snapshot()` 输出全部历史记录；连续 N 次任务后逻辑记录数和快照线性增长。R06 独立调查：`myMemoryAdapter.parseResponse` 在缺失 `responseStatus` 时跳过业务状态校验，仅检查非空字符串；`direct-probe.mjs` 以 HTTP 200 且非空译文即判定 `PASS_SHORT_SAMPLE`，未分列技术连通与质量。

## 2. R01 翻译恢复错误复用旧译文

### 失败原因
旧实现仅按 `segment.id` 从 `previous.results` 复制结果；任务 `key` 只含 adapter/profile/contentVersion/language 的字符串但从未与 previous 比对，也未记录逐片段输入身份。

### 修复
`packages/application/src/direct.ts`：

- 引入 `TaskIdentity`（`schemaVersion`、bookId、contentVersionId、languagePair、adapterId/Version、providerId、serviceProfileId/Version、modelRef、paramsVersion、promptRef、glossaryRef、contextRefs、generationConfig），`DirectTask.key = canonical(identity)`。
- `DirectTask` 记录 `identity`、`bookId`、`contentVersionId`、`languagePair`、`segments`；`SegmentResult.inputKey` 为 `canonical({id, chapterId, range, text})`。
- 仅当 previous 合法且 `previous.key === 当前 key` 时继承结果；逐片段还必须 `inputKey` 完全一致，否则该片段重置为 `pending`（局部失效，其他片段继续复用）。片段重排按 id/inputKey 匹配，不依赖数组顺序。
- 不同任务身份不继承任何旧结果；重复 segment id 直接返回 `DUPLICATE_SEGMENT_ID` 且零请求。
- 旧任务结构、键、身份字段、结果键集合、`inputKey`、译文非空白、attempts、quotaUsed、resumeAfterMs、blocked 等严格校验；任何损坏/未知字段/不一致均返回 `CORRUPT_TASK` 且零请求、不复用旧结果（含异常 try/catch 保护）。

### 回归测试
`tests/review-fixes.test.ts`：相同任务恢复、片段文本变化、contentVersion 变化、语言变化、服务/提供商变化及不匹配授权拒绝、7 类配置/上下文变化、跨书籍同 id、重复 segment id、损坏旧任务 9 种变体、片段重排、单句修改局部失效。实际全部通过。

## 3. R02 重试时授权失效

### 失败原因
授权只在片段进入重试循环前检查一次；`beforeRequest` 异步钩子之后、`sleep` 之后及重试发送前均未重新校验。

### 修复
- 引入统一 `checkSend`，在每一次真实网络发送之前执行两次（`beforeRequest` 前后各一次）：检查取消信号、本地模式（`options.localOnly` 及 profile.connection=`local`）、服务禁用（`options.serviceEnabled` 及 profile `enabled=false`/`disabled=true`）、免费/付费配置、共享限流期限、任务等待期限、`authorizeOutbound`（实时读取 grant/profile/provider/语言/字段/范围/时间）以及可选 `options.authorize(context)` 异步守卫（覆盖预算等应用状态）；异步回调返回后再次检查取消与全部授权条件。
- 等待 `sleep` 结束后的重试循环顶部重新执行 `checkSend`；授权失效返回明确错误码并保留已完成片段与可恢复状态，不发送后续请求。
- 异步 `beforeRequest` 抛错映射为 `BEFORE_REQUEST_FAILED`，不发送请求。
- 传输返回后若已取消，不写入完成结果、不调用持久化、不计入配额（迟到结果处理）。

### 回归测试
授权过期（等待期间）、异步 `beforeRequest` 撤销、提供商/目的/范围变化、本地模式切换、服务禁用、预算守卫拒绝、初始本地/禁用零请求、异步 `beforeRequest` 取消并保留已完成片段、重试等待期间撤销（1 次请求后停止）、传输中取消迟到响应不落库。实际全部通过。

## 4. R03 限流等待期限恢复失效

### 失败原因
恢复时未读取/校验 `previous.resumeAfterMs`，任务对象新建时不继承保存的等待期限；也未处理 HTTP-date 形式及跨任务共享限制。

### 修复
- 同任务恢复时继承 `previous.resumeAfterMs`；在任务开始及每次发送前检查 `now() < resumeAfterMs`，未到期返回 `RATE_LIMITED`、`blocked='RATE_LIMIT'`、零请求并保留期限；到期后清除并继续。
- 429 解析 `Retry-After` 支持秒数（含小数）与 HTTP-date（使用注入时钟 `nowMs`/可选 `wallNowMs`）；等待过长或重试耗尽时保存 `resumeAfterMs`；有界重试与退避保持。
- 新增有界 `RateLimitStore`（`maxEntries` 默认 256，过期清理）与 `rateLimitKey`；`RunOptions.rateLimitStore` 跨任务共享供应商限制，记录期限并在新任务/后续发送前阻断。`DirectTaskBlock` 扩展 `POLICY`/`CORRUPT`。
- 等待期间允许取消：恢复时信号已中止直接返回 `CANCELLED` 零请求。

### 回归测试
立即恢复被拒、重复点击被拒、JSON 序列化模拟刷新/重开被拒与到期恢复、59,999ms 仍阻断、HTTP-date 到期与等待中取消、共享 `RateLimitStore` 跨任务阻断与到期恢复、有界重试。实际全部通过；未对公共接口发起限流压力测试。

## 5. R04 空产物与部分覆盖错误记为完成

### 失败原因
`acceptProcessingResult` 未校验 artifacts 非空、逐产物契约、来源/版本/语言/对齐/依赖/重叠，且直接以调用者声明的 `result.range` 记入 `completedRanges`；`recordCompletedRange`、`advanceStage` 可绕过产物真实性。

### 修复
契约（`packages/contracts/src/processing.ts`）：
- `ProcessingWindow` 新增可选 `verifiedCoverage`（仅产物证明的覆盖范围）、`verificationPending`、`languages`；`ProcessingArtifact` 新增可选 `alignmentState`；`validateProcessingArtifact` 使用完整 `validateSourceLineage`、要求非空 `sourceRefs`、拒绝空白指纹；`validateProcessingWindow` 对 `verifiedCoverage` 排序不重叠校验，`complete` 必须所有阶段完成且 `verifiedCoverage` 覆盖窗口范围，`partial` 允许阶段全部完成但未验证。

应用（`packages/application/src/processing.ts`）：
- `acceptProcessingResult` 校验结果结构/窗口/任务/版本/profile/输入摘要（含 digest）/范围/阶段/语言；
- 空 `artifacts` → `EMPTY_RESULT`；每个 artifact 经 `validateProcessingArtifact` 校验；拒绝 `state!='ready'`、重复 id、版本不符、范围越界、来源/摘要/lineage 输入不匹配、错误 lineage 类型、非可信对齐（`UNTRUSTED_ALIGNMENT`）、阶段不适配产物类型、同组重叠范围、无效/循环/自引用依赖、缺失/错误语言（有 languages 上下文时校验目标/母语/源语言）、多产物类型混用；
- 仅以合法产物范围的并集计算 `confirmedRanges`；`completedRanges`/`verifiedCoverage` 只记录真实覆盖，不再信任声明范围；部分覆盖返回 `ok=true` 但只确认实际范围并标记 `incomplete=true`；全阶段完成且覆盖窗口全部范围才置 `complete`，否则 `partial` + `verificationPending=true`；
- 所有失败路径不修改输入窗口（原子失败）；返回 `published`、`confirmedRanges`、`incomplete`；
- `advanceStage` 全阶段完成但无产物覆盖时不再置 `complete`；`recordCompletedRange` 仅作 legacy 手工进度，不写 `verifiedCoverage`，`acceptProcessingResult` 不采信其完成声明。

### 回归测试
空数组、空白指纹、空来源、重复产物、范围重叠、范围缺口、多产物联合覆盖、部分覆盖确认、错误语言/缺失语言、失效产物、错误来源/摘要/lineage、错误版本/配置/窗口版本、不可信/缺失/已确认对齐、缺失/错误指纹/循环依赖、`recordCompletedRange` 与 `advanceStage` 绕过阻断、手动编辑保护（自动失效保护 vs 显式译文编辑）、原子失败。实际全部通过；原 R04 两项测试转绿，原 201 项断言全部保留通过。

## 6. R05 预算账本有界性

### 失败原因
`BudgetLedger` 将全部已结算/已释放 reservation 永久保存在 Map 并写入快照，记录数与快照大小随任务次数无限增长；快照恢复未校验损坏结构。

### 修复
`packages/application/src/budget.ts`：
- 拆分为 `#held`（在途，默认上限 `maxHeld=1024`）与 `#receipts`（终态回执，默认上限 `maxReceipts=128`，超出按插入顺序淘汰）；累计消费 `book/day/month` 保留；未结算未知费用仍为 held 待核对状态。
- `settle`/`release`/`revoke` 只能作用于当前 held；旧回执被淘汰后对旧 id 再次 `settle`/`release` 返回 `RESERVATION_NOT_HELD`，不会重复扣费或重新结算；近期终态回执支持幂等重复与冲突检测；释放后重复预占返回 `RESERVATION_RELEASED`。
- `snapshot()` 增加 `schemaVersion:1`，仅输出 held + 有界终态回执；`fromSnapshot` 严格校验 schema、允许字段、limits、spent 非负整数与上限、reservation 字段/状态/known 一致性、id 唯一、held/回执数量上限、held+spent 不超限；任何损坏抛出 `INVALID_SNAPSHOT` 或对应错误码。
- 新增 `rollover('day'|'month')`（`resetDay`/`resetMonth`）：day 重置日累计，month 重置月与日累计，保留书累计与在途预占；所有作用域同时在途计数。

### 测试与实测
- 10,000 次及 100,000 次连续预占/结算：`bookSpentMinor` 正确累计至 100,000；`snapshot().reservations.length <= 128`；JSON 逻辑序列化大小 `<100,000` 字节（逻辑大小，非 SQLite/IndexedDB 物理占用）；恢复耗时断言 `<1000ms`；旧 `r0` 结算/释放被拒且累计不变；近期重复/冲突正确；未知费用恢复后结算；跨作用域与日/月边界；损坏快照 15 种变体全部拒绝；`maxHeld`/`maxReceipts` 小上限验证。实际全部通过。

### 剩余限制
有界回执窗口外的旧 id 再次作为**全新预占**提交时，与全新 id 不可区分，无法在不引入无界历史的情况下精确识别；已淘汰旧 id 的重复**结算**仍必然失败，不会重复扣费。该限制已记录为有界幂等机制的边界。

## 7. R06 翻译成功判定与探针真实性

### 修复
`packages/application/src/direct.ts`：
- `myMemoryAdapter.parseResponse` 强化：HTTP 状态；必须存在合法 `responseStatus` 且为 200；`quotaFinished` 类型及 true；`exception_code`/`responseDetails` 错误信息 → `PROVIDER_ERROR`；非法/空响应结构 → `INVALID_RESPONSE`；可见字符为空（含零宽）→ `EMPTY_TRANSLATION`；HTML 错误页 → `ERROR_TEXT_RESPONSE`。
- 新增 `assessTranslation(source, translation, pair)`：硬失败（空白、超长 `>max(1000, 源字符×20)`、非法控制字符、HTML/供应商错误文本、目标语言明显错脚本 `TARGET_LANGUAGE_MISMATCH`）；软标记 `needs_review`（`UNCHANGED_SOURCE`、`LANGUAGE_UNCERTAIN`，目标语言未知/输出无字母）；自动通过仅表示通过自动检查，不声称翻译准确率。
- 运行器对每个成功响应执行评估，不同源文本返回相同译文 → `REPEATED_TRANSLATION` 失败且不落库；结果记录 `assessment`/`flags`/`inputKey`；`RunOutcome` 分列 `autoAccepted`/`needsReview`。
- `scripts/direct-probe.mjs`：默认离线与显式 `GF_DIRECT_PROBE=1` 保持；响应评估分列 `technicalOk` 与 `assessment`（`auto_checked`/`needs_review`/`failed`），汇总 `technicalPassed`、`qualityAutoChecked`、`qualityNeedsReview`、`qualityFailed`、`humanReview: NOT RUN`、`accuracyClaimed:false`；新增 `--self-test` 离线合成响应自检。**未重新发起公网真实请求，保留此前 6 次真实浏览器证据与原始状态，未消耗公共额度。**

### 测试
`tests/review-fixes.test.ts`：MyMemory 7 类严格解析失败、`assessTranslation` 正常/空白/超长/控制字符/错误文本/明显错误语言/不确定目标/未知语言/未变更文本、运行器重复输出拒绝与 needs_review 不算自动通过、探针 `--self-test` 与默认离线输出（通过子进程实际执行）。实际全部通过。

## 8. 相邻模块综合审计

- 任务身份与结果身份：`DirectTask.identity`/`key`/逐片段 `inputKey` 一致；损坏/身份不匹配旧任务不复用；跨书/供应商/配置隔离。
- 授权与发送之间异步变化：双重 `checkSend`（`beforeRequest` 前后）覆盖取消/过期/撤销/提供商/目的/范围/本地模式/服务禁用/预算守卫；传输返回后取消不落库。
- 取消后迟到结果：直接传输迟到响应丢弃；处理结果旧窗口版本、取消窗口、旧任务/输入/配置版本拒收。
- 重新识别及修改文本后的局部失效与手工修订保护：`planInvalidation` 对 `text_revision` 仅将 transcript/translation/alignment 作为根并沿依赖传播，`manualEdit` 产物默认不受自动失效（显式 `translation_edit` 仍可编辑替换）；`applyProfileChange` 同样保护人工修订。
- 批量处理部分成功恢复：`acceptProcessingResult` 只确认真实覆盖，缺口保留，后续可继续追加覆盖至完成；失败原子不变。
- 服务商切换后的预算及授权隔离：授权按服务实例版本/提供商校验；预算付费守卫按实时 profile 成本重检；服务路由不回退（既有测试保留）。
- 直接恢复不可信快照：`DirectTask` 与 `BudgetLedger.fromSnapshot` 均做完整结构/边界校验，异常不抛出未处理崩溃且不采用旧值。
- 累计队列及 Map 无界增长：`BudgetLedger` held/回执有界、`RateLimitStore` 有界并过期清理；`DirectTask.results` 仅按当前任务片段数有界，不累积历史。
- 共享内容包泄露本地凭据及私人数据：既有白名单导出/递归私有键拒绝/依赖许可测试保持通过；本轮无新增共享字段。

## 9. 验收命令与结果

```text
npm run lint                         PASS
npm run typecheck                    PASS
npm test -- --maxWorkers=1           18 files, 231 tests passed（原 201 项全部保留 + 新增 30 项）
npm run build                        PASS（player JS 203.88 kB / gzip 68.30 kB）
git diff --check                     PASS
npm run test:browser -- smoke        PASS（Chromium 156.0.8078.159）
node scripts/direct-probe.mjs        NOT RUN（默认离线，零网络请求）
node scripts/direct-probe.mjs --self-test  SELF TEST PASS
```

受影响浏览器回归仅需 smoke（本轮未改 Web 播放器代码）；重型测试均单 worker 串行，未修改树莓派资源保护阈值；未调用付费服务、未修改其他项目/生产环境、未部署、未合并 main、未 force push。

## 10. 修改文件

- `packages/application/src/direct.ts`：R01/R02/R03/R06。
- `packages/application/src/budget.ts`：R05。
- `packages/application/src/processing.ts`、`packages/contracts/src/processing.ts`：R04 与手工修订失效保护、契约扩展。
- `scripts/direct-probe.mjs`：R06 探针分类与离线自检。
- `tests/review-fixes.test.ts`：R01–R06 专项回归 30 项（含 7 项原始失败用例）。
- `docs/evidence/PHASE_II_0_REVIEW.md`、`docs/evidence/PHASE_II_PROGRESS.md`。

## 11. 兼容性与剩余限制

- 旧 manifest/内容包与既有 201 项测试保持通过；R04 新契约字段均为可选，不重写旧包。
- `DirectTask` 结构增加必填 `identity`/`bookId`/`inputKey`；由旧版代码生成的未持久化 DirectTask 快照会被判为 `CORRUPT_TASK` 并安全重建，不复用旧译文。
- 翻译自动检查仅基于业务状态/结构/脚本与重复模式的启发式，不是翻译准确率或语言识别的证明；人工质量复核仍 NOT RUN。
- 未重新请求真实 MyMemory 或其它公共服务；真实 429/HTTP-date/跨日恢复仍为模拟验证；长文免费客户端直连门禁继续 BLOCKED。
- 预算回执窗口外的旧 id 全新预占不可精确识别（已在 R05 限制说明）；快照大小为逻辑序列化大小，非物理存储测量。
