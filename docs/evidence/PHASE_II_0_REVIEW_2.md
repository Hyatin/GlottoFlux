# Phase II-0-R2 / II-1A-R2 第二轮独立评审修复报告

- 基准提交：`c1aa7fe417a893a38544c7600fbc6bdff6dd4197`
- 分支：`phase-ii/content-and-direct-services`
- 修复提交：`ad67cbe`（代码与测试）
- 日期：2026-12-31
- 范围：RR01–RR04 原始失败复现、修复、专项回归、工程验收。未进入 II-1B/Phase III，未部署、未合并 main、未 force push、未调用收费服务、未新增真实公共接口请求。

## 1. 原始失败复现（未修改 `c1aa7fe` 代码）

新增 `tests/review-fixes-2.test.ts` 后，先在基准代码上运行 4 项评审复现用例，**全部失败**（原始日志保留于本次会话 `/tmp/gf-review2-before.log`）：

```text
Test Files  1 failed (1)
Tests       4 failed (4)
```

| 编号 | 原始复现步骤 | 基准实际结果 | 期望 |
|---|---|---|---|
| RR01 | asr/alignment/translation/synthesis 计数全部推进至 totalUnits，仅提交覆盖整个窗口的 translation 产物 | `window.state === 'complete'` | 不得 complete |
| RR02 | `BudgetLedger` 连续 129 次 reserve+settle（金额 1），保存/恢复快照后重放第一笔 `r0` 的 reserve+settle | `reserve('r0')` 返回 `ok:true`，累计变为 130 | 拒绝旧操作重放，累计保持 129 |
| RR03 | `Thanks.`→`谢谢。`、`Thank you.`→`谢谢。`、`Good morning.`→`早上好。` | 第 2 段返回 `REPEATED_TRANSLATION`，任务中断 | 合理重复允许继续处理 |
| RR04 | `expiresAtMs=500`、模拟时钟 0；异步 `authorize` 第 2 次调用将时钟推进至 1000 后返回成功 | `transport` 调用 1 次 | `transport` 调用 0 次并报 `GRANT_EXPIRED` |

## 2. RR01 多阶段制作完成证据错误合并

### 失败原因
旧实现将所有产物范围合并为单一全局 `verifiedCoverage`，完成判定只检查该全局范围是否覆盖窗口，且 `complete` 还要求所有阶段计数为 `done`；不同阶段产物可相互替代，阶段计数本身也不能区分是否有真实产物。

### 修复

契约（`packages/contracts/src/processing.ts`）：
- 新增 `StageRequirement`（`stage`、`necessity: required|optional`、`evidenceKinds`、可信既有资源 `satisfiedBy`、`optional` 才允许的 `skipped`）与 `ExistingResourceSatisfaction`（`resource` 必须匹配窗口 `inputRefs` 引用与摘要、`trust` 仅 trusted/user_confirmed、`evidenceRef`、半开范围、按阶段兼容资源类型）。
- 新增 `StageCoverage`（每阶段独立 `artifactRanges` 与 `existingRanges`），服务端/本地快照仅保存每阶段合并后的范围（有界，按窗口阶段和范围分段，不建立永久逐事件历史）。
- `ProcessingWindow` 新增可选 `stageRequirements`、`stageCoverage`；`verifiedCoverage` 语义修订为**所有必需阶段满足范围的交集（全局完整覆盖）**；`completedRanges` 为所有阶段已确认范围的并集（进度）。
- 完成判定 `requiredStageCoverage` / `isWindowProductionComplete`：必需阶段必须分别由对应 `evidenceKinds` 的合法产物或经校验的既有可信资源证明；不同阶段产物不能互相替代；阶段计数不参与完成判定；可选阶段（默认 `auxiliary`、`import`、`vad`、`segmentation` 无可证明产物）未完成或显式跳过不阻塞完成。
- 既有资源无需重复生成：如已有原声（`original_audio` 满足 synthesis）、已有原文（`original_text` 满足 asr）、已有对齐、已有译文可分别满足对应必需阶段；资源引用/摘要不匹配、资源类型与阶段不兼容、非 trusted/user_confirmed 均拒绝。
- 校验器：校验 `stageRequirements` 与阶段集合一致、必需阶段不可跳过、既有资源范围合法；校验 `stageCoverage` 范围与 `existingRanges` 必须与满足条件一致；`verifiedCoverage` 必须等于必需阶段覆盖交集；旧版无阶段字段的快照允许非 complete 恢复但旧 `verifiedCoverage` 不被采信，旧版 `complete` 快照因无阶段证据被拒绝 `UNVERIFIED_COMPLETION`。

应用（`packages/application/src/processing.ts`）：
- `openWindow` 支持 `stageRequirements`；显式既有资源可令阶段初始满足，全部必需阶段已被可信既有资源满足时即为 `complete`（不需要调用生成）；未显式提供时保持旧窗口形状兼容。
- `acceptProcessingResult`：按产物类型/阶段归属更新对应阶段 `artifactRanges`（同一结果可包含多阶段产物；`result.stage` 时只接受该阶段允许的产物类型），不再以产物范围直接当作全局完成；仅将必需阶段覆盖交集写入 `verifiedCoverage`；部分覆盖/互补不完整/仅部分 TTS 时 `verifiedCoverage` 只含真实全局交集或不设置，状态保持 `partial`/原运行态并标记 `verificationPending`；所有必需阶段真实完成才 `complete`。
- `advanceStage` 全阶段计数完成但无必需阶段证据时只进入 `partial + verificationPending`；`recordCompletedRange` 仍只作 legacy 手工进度且不被采信。
- `chapterAvailability` 除保留阶段计数兼容外，按阶段已确认覆盖/既有资源启用可用播放能力（原声可听、译音可听、译文可读、对齐可信、转写就绪），支持部分制作结果继续播放。

### 专项回归测试（`tests/review-fixes-2.test.ts`）
- 所有阶段计数完成但只有翻译产物：`state=partial`、`verifiedCoverage` 未设置、缺失阶段覆盖为空。
- 缺失原声对齐：有 transcript/translation/speech 产物仍不 complete。
- 只有部分 TTS：`verifiedCoverage` 仅为其与其它必需阶段交集 `[0,2)`，`completedRanges` 为进度并集。
- 不同阶段覆盖互补但不完整：阶段 1 覆盖 `[0,2)`、阶段 2 覆盖 `[2,4)`，不产生全局 `verifiedCoverage`，状态不 complete。
- 全部必需阶段真实完成：多阶段产物联合发布后 `complete`、`verifiedCoverage=[0,4)`、`verificationPending` 清除。
- 可选辅助阶段未完成：必需阶段完成后仍 `complete`；必需阶段 `skipped=true` 被拒绝 `CANNOT_SKIP_REQUIRED_STAGE`。
- 已有合法音频/原文/对齐/译文无需重新生成：可信既有资源满足对应阶段，仅补翻译产物即可 complete；全部既有满足时无需任何产物即可 complete；不可信、引用不匹配、资源类型不兼容均拒绝。
- 旧快照恢复：去除新字段并带旧 `verifiedCoverage` 的旧窗口可校验并继续发布真实阶段产物后完成；旧 `complete` 快照被拒绝；未采信旧覆盖。
- 部分制作结果继续播放：仅部分译文产物时 `translationReadable=true`，原声仍可播放。
- 原 231 项中涉及处理窗口的行为断言全部保持通过。

### 剩余限制
- 阶段覆盖范围来自已校验产物并在窗口内按阶段合并；从不可信外部快照恢复时无法重新校验已保存范围的原始产物字节，依赖快照可信性。
- 既有资源可信性由调用方提供的 `trust` 与 `evidenceRef`（经校验引用窗口输入）声明，不在本纯逻辑层验证外部证据内容。
- 不要求 ASR 的『已有原文』以及直接可听原声需由窗口/制作 Profile 显式提供 `stageRequirements.satisfiedBy`；未提供时仍按窗口阶段默认要求产物。

## 3. RR02 预算回执淘汰后的完整请求重放

### 失败原因
上一轮仅使用固定 128 条终态回执窗口；回执被淘汰后同一 ID 再次 reserve+settle 被视为全新操作，累计被重复扣费。仅禁止旧 ID 重复 settle 不足以防止完整请求重放。

### 修复
`packages/application/src/budget.ts`：

- 新增结构化操作身份 `BudgetOperationIdentity { issuer, scope, sequence }`（`ReserveRequest.operation` 可选）；同时兼容简单短前缀+尾随十进制序号 ID（如 `r0`、`op-12`、`scope-a:1`）作为兼容水位键，兼容解析不使用词典序/字符串长度比较。
- 有界幂等状态（默认常量 `BUDGET_LEDGER_DEFAULTS`）：
  - `maxHeld=1024` 在途预占；
  - `maxReceipts=128` 终态回执窗口；
  - `maxWatermarkKeys=128` 操作作用域水位；
  - `maxOutOfOrder=256` 每作用域有界乱序窗口。
  - 每作用域保存已确认水位 `watermark`（初始 -1）与 > 水位的有界窗口 `{sequence,state:held|done}`；不在持久化中建立永久逐事件历史 Map。
- 语义：
  - 已确认水位及以下旧序号重放返回 `OPERATION_ALREADY_CONFIRMED`，零副作用；仍在回执窗口内的近期重复请求保持既有幂等/冲突行为（`duplicate:true` / `RESERVATION_CONFLICT` / `RESERVATION_RELEASED`）。
  - 乱序结算：高序号先结算不提前越过尚未结算的低序号 held；低序号完成后水位推进至已终结最大序号并释放窗口项；水位推进前窗口项有界（超窗口拒绝 `OPERATION_OUT_OF_WINDOW` / `OPERATION_WINDOW_FULL`，属于安全阻塞）。
  - 不同 `(issuer,scope)` 使用独立水位，相同序号互不影响；`rollover('day'|'month')` 只重置日/月累计，水位保留，旧任务跨日/跨月恢复后仍拒绝重放。
  - 快照 `watermarks` 持久化有界水位与窗口；`fromSnapshot` 严格校验 schema、允许字段、watermark 类型/范围（≥-1）、窗口序号 > watermark、状态、唯一性、窗口大小上限、水位键数量上限、reservation 的 `operationKey/sequence` 一致性与 held/done 对应关系；任何损坏或旧 `complete` 类型不一致抛 `INVALID_SNAPSHOT`。旧版无操作字段且无 `watermarks` 的快照仍可恢复。
  - 未知外部费用：`settle` 不再把未知费用 `null` 当作 0 结算；未知费用必须提供实际金额（否则 `UNKNOWN_COST_REQUIRES_ACTUAL` 并保持 held 待核对）；释放可取消未执行预占。
  - 已文档化区分：本地逻辑预算累计（本账本）、服务商真实计费、未知外部执行结果（held 待核对/`UNKNOWN_COST_REQUIRES_ACTUAL`）、外部幂等支持（供应商不支持时账本只能防止本地重复计费/重放，不能无条件保证外部恰好一次扣费）。

### 专项回归测试
- 129 次后第一笔完整重放（含快照恢复）：拒绝 reserve/settle，累计保持 129。
- 10,000 次后旧请求完整重放：拒绝，累计保持 10,000。
- 100,000 次记录规模有界：`reservations <= 128`、`watermarks` 1 条、JSON 逻辑序列化 `< 200,000` 字节；恢复后重放拒绝、累计保持 100,000。
- 快照恢复后重放、跨日/跨月恢复后重放：均拒绝且累计/周期计数正确。
- 并发预占（同步批量 4 笔）与乱序结算：水位推进正确、窗口清空、累计正确；有界乱序窗口越界/满拒绝并可在结算释放后继续。
- 重复计费确认/异常响应丢失：同 ID 同操作重复 reserve 幂等不重复占用；重复 settle 不重复扣费；未知费用缺实际值拒绝且保持 held，恢复后以实际值结算。
- 不同作用域同编号操作：独立水位、互不阻塞、各自重放被拒。
- 损坏水位 14 种变体全部抛 `INVALID_SNAPSHOT`；旧形状无操作字段快照可恢复。
- 原预算测试全部保留通过。

### 实际资源开销与剩余限制
- 单测全量（19 文件 252 项）耗时 15.79 s，较上轮 11.9 s 增加主要来自 10k/100k 预算循环；单 worker 串行执行。快照逻辑 JSON 大小断言 `<200KB`（非 SQLite/IndexedDB 物理占用测量）。
- 无显式 `operation` 且不符合短前缀+数字序号格式的任意不透明 ID（例如长随机 ID）只能使用有界终态回执窗口：回执淘汰后无法可靠判定旧操作，调用方应使用 `operation {issuer,scope,sequence}` 获得完整重放保护。
- 超出乱序窗口的新序号会被安全阻塞（需先推进水位）；水位作用域数量有上限（超出返回 `TOO_MANY_OPERATION_SCOPES`，不无限增长）。
- 供应商不支持幂等时，请求已送达但响应丢失的外部费用仍可能需要人工对账；本账本仅保证本地逻辑累计不重复与状态可核对。

## 4. RR03 合理重复译文被错误阻断（产品规则明确修订）

### 失败原因与规则修订
上一轮 R06 将“不同原文出现相同译文”一律硬失败 `REPEATED_TRANSLATION`，导致 `Thanks.`/`Thank you.` 等合理同译被阻断。该规则被认定为**错误产品规则**，本轮明确修订：
- 原失败记录保留：`docs/evidence/PHASE_II_0_REVIEW.md` 第 7 节记录旧规则及旧测试断言（`tests/review-fixes.test.ts` 原断言 `expect(r1.error?.code).toBe('REPEATED_TRANSLATION')`、`persisted=1`、第二段 failed）。
- 修订依据：合理重复默认允许继续处理；禁止以两个结果相同判定整本制作失败；区分技术失败/业务失败/格式错误/质量可疑/合理重复/待人工校验。
- 已同步修订 `tests/review-fixes.test.ts` 该测试断言为允许合理重复并检查 `REPEATED_OUTPUT`/`REASONABLE_DUPLICATE` 标记；原测试其余断言（错误语言、不确定标记等）保留。

### 修复（`packages/application/src/direct.ts`）
- 取消 `REPEATED_TRANSLATION` 硬失败。
- 重复译文分类：
  - 不同源文本同译文短输出（≤24 字符）且连续重复计数 ≤2 → 合理重复：继续处理，标记 `REPEATED_OUTPUT` + `REASONABLE_DUPLICATE`，不降级为可疑。
  - 更长重复或连续重复计数 ≥3 → 标记 `needs_review` + `REPEATED_OUTPUT_SUSPICIOUS`，仍继续处理。
  - 连续 ≥5 次不同源文本返回同一译文 → 当前结果标记 `needs_review` + `REPEATED_OUTPUT_BURST` 并持久化后**安全暂停**：`blocked='REVIEW'`、错误码 `REPEATED_OUTPUT_REVIEW`，后续片段不再发送；已成功片段保留。
  - 暂停任务恢复需显式 `acknowledgeRepeatedOutput: true`；否则零请求保持 REVIEW 暂停。重复检测状态由当前任务结果/片段有界重算，不建立永久历史。
- 保留真正异常检测：HTTP 错误、业务状态/配额/供应商错误、空白/零宽、非法结构、控制字符、超长、目标语言明显错误、错误文本等仍硬失败。
- 探针 `scripts/direct-probe.mjs` 仅将重复输出列为 `needs_review` 标记，未新增真实网络请求；`--self-test` 保持通过。

### 专项回归测试
`Thanks.`/`Thank you.`、`Yes.`/`Yeah.`、`Okay.`/`All right.`、人名/缩写、重复对白、重复章节标题均无错误完成；连续大量无关长句返回相同异常译文时标记 needs_review 并在阈值安全暂停，不发送后续片段；无确认恢复零请求，显式确认后继续；供应商配额错误、空白结果、非法 JSON 仍分别返回 `QUOTA_EXHAUSTED`/`EMPTY_TRANSLATION`/`INVALID_JSON`。

### 剩余限制
- 分类阈值（24 字符、连续重复阈值 2/3/5）是保守启发式，不代表翻译质量或准确率判断；人工复核仍 NOT RUN。
- 非连续大量重复只标记 needs_review，不自动暂停；需要后续产物级人工审校流程（II-1C/后续）。
- 未重新发起真实公共接口请求，旧 6 次 MyMemory 真实证据保持不变。

## 5. RR04 异步授权守卫执行期间授权失效

### 失败原因
`checkSend` 在 `await options.authorize(...)` 返回后只再次检查取消信号，未执行同步最终授权/实时状态校验，导致守卫异步执行期间授权过期仍发送请求。

### 修复（`packages/application/src/direct.ts`）
- 将检查拆分为纯同步 `syncCheck` 与异步 `checkSend`：
  - 每次 `checkSend` 先执行 `syncCheck`，再执行异步 `options.authorize`（纯权限检查），返回后**再次执行同步 `syncCheck`**；不通过即失败且不发请求。
  - `syncCheck` 覆盖：取消信号、本地模式/`profile.connection=local`、服务禁用/`enabled=false`/`disabled=true`、授权 `id/version` 实时变化（`GRANT_VERSION_MISMATCH`）、adapter/profile/provider 服务与配置身份变化（`SERVICE_MISMATCH`）、免费/付费模式、共享限流 store 期限、任务等待期限、`authorizeOutbound`（有效期/撤销/目的/服务版本/书籍/语言/字段/范围实时读取）。
  - 发送路径在 `beforeRequest` 异步等待后、异步守卫后、重试等待后、恢复时均执行上述同步校验；最后一次同步校验后到实际 `transport` 调用之间不再有任何 `await`。
- 区分纯权限检查与有副作用预算预占：
  - `options.authorize` 明确为**纯权限检查**（可被调用两次：等待前后，不得有副作用）。
  - 新增 `options.reserveBudget` 同步钩子：每个实际网络发送尝试最多执行一次；在任何授权/实时校验通过后执行，失败不发送。避免重复执行守卫导致多次预算扣减。
- 取消/迟到结果：传输返回后若已取消，不落库、不计本地配额、不继续后续片段，并标记 `task.quotaUncertain=true`（请求可能已到达供应商，实际外部配额未知）；不承诺撤回已发送请求。

### 专项回归测试
- 独立复现：第二次守卫调用推进时钟至 1000 后 `transport` 调用 0 次、`GRANT_EXPIRED`、`requests=0`。
- 异步守卫期间：授权撤销、切换本地模式、服务禁用、profile 配置版本变化、adapter 身份变化、授权版本变化、共享限流期限新增、取消信号均零发送并返回对应错误码/阻塞状态。
- 纯守卫可调用两次但 `reserveBudget` 仅执行一次；`reserveBudget` 拒绝时零发送；传输期间取消的迟到响应标记 `quotaUncertain=true` 且不落库。
- 上轮 R02 异步 beforeRequest/等待过期/预算守卫等测试保持通过。

### 剩余限制
- 已发送请求无法撤回，供应商可能已计费；本层只阻止后续发送并记录未知配额标志。
- `reserveBudget` 按每次实际发送尝试执行一次（重试属于新的发送尝试）；调用方应使用幂等预算操作 ID 与 RR02 账本配合。

## 6. 相邻检查与范围控制

- 未扩大范围到不相邻模块；未变更 Web 播放器代码；未新增真实网络请求或付费调用。
- 修复过程中发现并修正 `BudgetLedger` 非数字 ID 预占未写入在途集合的回归，已由原有预算测试与新增测试覆盖。

## 7. 验收命令与结果

```text
npm run lint                          PASS
npm run typecheck                     PASS
npm test -- --maxWorkers=1            19 files, 252 tests passed（原 231 项保留，其中 1 项旧错误规则断言按上文修订；新增 21 项）
npm run build                         PASS（player JS 203.92 kB / gzip 68.33 kB）
git diff --check                      PASS
node scripts/direct-probe.mjs --self-test  SELF TEST PASS
node scripts/direct-probe.mjs         NOT RUN（默认离线，零网络请求）
npm run test:browser -- smoke         PASS（Chromium 156.0.8078.159）
```

## 8. 修改文件

- `packages/contracts/src/processing.ts`：阶段要求/覆盖与既有资源契约、完成语义与校验。
- `packages/application/src/processing.ts`：阶段产物归属、覆盖更新、完成判定、既有资源开放、可用播放能力、旧快照恢复。
- `packages/application/src/budget.ts`：有界操作水位/乱序窗口、重放拒绝、快照校验、未知费用结算拦截。
- `packages/application/src/direct.ts`：合理重复与异常连续重复处理、纯权限/副作用钩子分离、最终同步核验、迟到响应未知配额标记。
- `tests/review-fixes-2.test.ts`：RR01–RR04 原始复现 4 项与扩展专项共 21 项。
- `tests/review-fixes.test.ts`：按 RR03 允许的规则修订旧重复译文硬失败断言，其余保留。
- `docs/evidence/PHASE_II_0_REVIEW_2.md`、`docs/evidence/PHASE_II_PROGRESS.md`。

## 9. 剩余总体限制

- 长文免费客户端直连门禁保持 BLOCKED；未重新消耗公共额度。
- 真实 429/跨日恢复、D07 产品链路、FR40、真机与人工听感/翻译质量仍 NOT RUN。
- 本轮未做物理存储占用测量，只记录逻辑记录数与 JSON 序列化大小。
