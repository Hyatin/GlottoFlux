# Phase II-1B 实施证据 · AI 服务中心与 R3 评审修复

- 基准提交：`bc0331c71adb4ff45402d34eaa3e5a44885a982e`
- 分支：`phase-ii/content-and-direct-services`
- 日期：2026-12-31
- 交付提交：
  - `5ccd04f` Fix third-round review findings R3-01 to R3-04
  - `51a598d` Implement Phase II-1B service center domain, adapters and credentials
  - `5f52623` Add AI Service Center web UI, local persistence and browser acceptance
  - 本文档提交见 Git 历史。
- 范围：R3-01–R3-04 修复与 II-1B AI 服务中心。未进入 II-1C、II-2、Phase III，未部署、未合并 main、未 force push、未调用收费 API。

## 1. 总体结论

- R3-01–R3-04 在基准 `bc0331c` 上全部复现失败，修复后原始复现与扩展专项通过。
- II-1B 服务中心契约、纯逻辑、适配器、本机凭据、本地生命周期与真实 Web UI 已实现；既有播放宿主保持单实例。
- 全量验证通过：**21 文件 274 项测试**（原 252 项保留，其中 `tests/profiles.test.ts` 付费预算断言按 R3-01 规则明确修订并记录；新增 `review-fixes-3` 9 项 + `service-center` 13 项）、lint、typecheck、build、diff check、探针离线自检、浏览器 smoke、真实 Chromium 服务中心验收（10 张截图）。
- 未声明真实生产供应商接入成功；未读取或使用任何用户 API 密钥。

## 2. R3-01–R3-04 原始复现与修复

### 2.1 原始失败证据

在未修改基准 `bc0331c` 上新增 `tests/review-fixes-3.test.ts` 后运行，原始日志保留于 `/tmp/gf-review3-before.log`：

```text
Test Files  1 failed (1)
Tests       4 failed (4)
```

| 编号 | 复现 | 基准实际 | 修复后 |
|---|---|---|---|
| R3-01 | `allowPaid:true`，不透明 ID（`book-chapter-first`/`chunk-1-end`）129 笔 paid 操作，快照恢复重放第一笔 | 无结构化身份仍接受，重放导致累计 130 | 付费缺少 `operation` 直接 `OPERATION_IDENTITY_REQUIRED`；结构化付费 129 笔恢复重放被拒，累计 129 |
| R3-02 | 第二次 `authorize` 期间用嵌套 `queueMicrotask` 在 checkSend 内部最终检查后、调用者恢复前设置 `localOnly=true` | transport 仍调用 1 次 | 调用者发送位置最终同步检查拦截，transport 0，`LOCAL_MODE` |
| R3-03 | `reserveBudget` 内 `AbortController.abort()` 后返回成功 | transport 调用 1 次 | transport 0，`CANCELLED`，`releaseBudget`/handle 释放一次 |
| R3-04 | transport 执行中取消并返回模拟成功，记录 `quotaUncertain=true`；使用原任务立即恢复 | 新 transport 再次调用 | 默认 `QUOTA_RECONCILIATION_REQUIRED`、0 请求、未知状态保留 |

说明：R3-02 使用嵌套微任务才能准确落在“checkSend 内部同步检查完成后、调用者 await 恢复前”；单层微任务会被内部检查捕获，不能复现基准问题。

### 2.2 R3-01 付费结构化操作身份

- `BudgetLedger.reserve` 在任何可能收费判断（`paid:true`、metered 正单价、unknown 成本）下要求显式 `operation {issuer,scope,sequence}`；缺失直接返回 `OPERATION_IDENTITY_REQUIRED`，不再使用 ID 尾随数字猜测付费序列。
- 免费旧接口保留简单短前缀+数字的兼容水位与不透明 ID 的有界终态回执窗口。
- 保留有界水位/乱序窗口/快照校验；付费结构化 129 笔后快照恢复重放被水位拒绝且无法重新结算（累计保持 129）。
- 旧测试 `tests/profiles.test.ts` 中原断言“付费服务无 operation 且 allowPaid=true 时 reserve 成功”按新规则明确修订：无 operation 断言失败（`OPERATION_IDENTITY_REQUIRED`），补充结构化 operation 成功断言。

### 2.3 R3-02 最终同步检查位于调用者发送位置

- `checkSend` 仅负责预检与异步纯权限守卫；实际发送前的**同步最终核验**在发送循环中紧邻 `transport` 执行，位于所有 `await`、微任务与 `reserveBudget` 之后。
- 最终核验覆盖授权有效期/撤销、取消、本地模式、服务启用/禁用、本地 profile 连接、授权 ID/版本、adapter/profile/provider 身份、范围/字段、共享限流期限。
- 专项测试覆盖 8 类实时状态通过嵌套微任务在内部检查后改变：本地模式、服务禁用、取消、撤销、过期、授权版本、profile 版本、共享限流，全部 0 发送。

### 2.4 R3-03 预占后取消与安全释放

- `reserveBudget` 签名扩展为可返回 `{release?}` handle；新增 `releaseBudget(context)` 回退释放钩子。
- 预占成功后紧邻发送前再次同步核验；失败且确定尚未发送时只释放一次（handle 优先，否则 `releaseBudget`），释放抛错也绝不发送。
- 预占失败不释放；请求已实际发送后的网络失败不释放（可能已产生外部费用）。
- 专项测试：abort 后 0 发送 + 释放 1 次；handle 优先不调用 fallback；释放回调抛错仍 0 发送；实际发送后失败不释放。

### 2.5 R3-04 未知配额恢复与对账

- `DirectTask` 新增有界字段 `quotaUncertainSegments`（当前任务片段集合内）与 `reconciledMinor`（用户确认的外部费用，非历史流水）；快照任务校验与恢复保留这些字段。
- 迟到取消响应记录 `quotaUncertain=true` 与对应片段 ID；不落库、不计本地配额、不发送后续片段。
- 恢复策略：
  - 完全本地或确定免费且无配额（`connection=local`，或 `cost.kind=free` 且 adapter 无匿名配额限制）→ 清除未知状态并允许安全恢复。
  - 有限免费配额（如 MyMemory 5000 字符/日）→ 默认阻塞 `QUOTA_RECONCILIATION_REQUIRED`；显式 `reconcileUnknown.state='not_charged'` 不追加计量；`state='charged'` 对未知片段保守追加一次计量（重复恢复不会重复追加）。
  - 可能收费/未知费用（metered/unknown）→ 额外要求 `userConfirmed:true` 与 `chargedMinor`，记录 `reconciledMinor` 后方可恢复；缺项继续阻塞且保留未知状态。
- 未将未知费用/配额静默视为零。

## 3. 服务中心架构与契约

- 契约：`packages/contracts/src/service-center.ts`（`ServiceCenterState`、`ServiceHealth`、`ServiceHealthState`、`ServiceError`、能力独立请求/结果、`ServiceAdapter` 接口、`ServiceConfigExport`、错误类别）；`profiles.ts` 对既有 `AiServiceProfile` 扩展可选字段（`enabled`、`selectedModelId`、`timeoutMs`、`maxRetries`、`customPrompt`、`customParams`、`endpointUrl`），未另建冲突模型。
- 应用：`service-center.ts`（供应商目录、版本化 CRUD、默认/模型/健康/本地模式、任务绑定捕获、删除影响、白名单导出、导入禁用远端、适配器注册表）、`service-adapters.ts`、`credentials.ts`。
- 关键规则：
  - 服务编辑递增 revision/version；旧版本拒绝；默认引用随同实例更新迁移（不替换 provider）；已有任务绑定保留旧版本。
  - 删除被默认引用的服务必须先明确确认并只清除默认；不自动替换提供商；不删除加工产物或已有译文/音频。
  - 连接健康每个服务仅保存一条最新记录，无调用次数历史；状态与耗时仅来自实际测试/注入时钟。
  - 适配器注册表精确解析，未知/不支持不回退；错误标准化输出固定安全文案与修复建议键，不携带上游原文/凭据。

## 4. 适配器能力矩阵（真实验证边界）

| 适配器 | 本轮实现 | 真实外部验证 |
|---|---|---|
| 本地测试适配器 | 9 类能力独立输出结构（`testOnly`），无网络，可用，支持取消 | 单元测试与 Chromium UI 测试连接均可用；未产生真实语音，不冒充语音质量 |
| MyMemory 受限测试 | 复用既有请求构造/严格解析；`explicitConsent` 才允许探测/执行；本地模式阻止；费用/额度估算 | 本轮**未发起真实网络请求**；此前 6 次公共短句证据保持；长文 BLOCKED |
| 浏览器原生翻译 | 检测 `Translator` 是否存在及 `availability`，不下载语言包；执行返回 `PENDING_INTEGRATION` | Chromium 156 检测为 `downloadable` → `degraded`；无真实翻译执行 |
| OpenAI 兼容接口 | 配置/模型/语言/费用校验、`/chat/completions` 与 `/models` 请求构造、响应解析、超时/重试/取消、错误标准化 | **仅 mock transport 验证**，未使用任何真实密钥或收费调用 |
| 自定义 Endpoint | Endpoint 校验、JSON 请求/解析、显式同意、重试/超时/取消 | 仅 mock；未连接真实服务 |
| LibreTranslate 自托管 | `/translate`、`/languages` 请求/解析、本地回环 http 允许 | 仅 mock；未启动或连接真实实例 |
| 官方托管（预留） | 目录状态 `pending_integration` | 未接入，不伪造成功 |

模拟验证覆盖：429 重试与退避（注入 sleep）、401/403、402、404、5xx、超时、断网、非法/空白响应、本地模式阻断、缺少凭据/显式同意零请求、任务取消、费用估算（free/free_quota/character/token 未知/unknown）、语言覆盖检查。

## 5. 凭据管理与风险说明

- `CredentialVault`/`MemoryCredentialVault`（纯逻辑）与 `apps/web/src/service-store.ts`（浏览器）：按 owner（游客与账户 UUID）使用不同命名空间；会话模式 `sessionStorage`、持久模式 IndexedDB；支持保存/替换/删除/清空/列出摘要（仅 ref/mode/length，无密钥）。
- 配置只保存 `credentialRef`；导出经白名单剥离 `credentialRef`；导入不导入凭据并默认禁用远端连接；适配器错误不回传原始异常消息；`redactSecrets`/`containsCredentialLikeValue` 提供额外检查。
- **安全边界如实说明**：浏览器本机存储不是加密；同源恶意脚本可以读取本地存储；Base64 不是加密；本轮未实施持久化加密。界面与规格均明确提示。Chromium 验收确认页面正文、网络请求未出现测试凭据哨兵。
- 账户/游客隔离：纯逻辑 owner 隔离与命名空间单元测试通过；本轮 Chromium 仅验证游客持久化与刷新恢复，未重新执行完整登录账户切换的浏览器 E2E（依赖既有 I-C-A 隔离，列为未运行项）。

## 6. Web 界面与真实 Chromium 验证

入口：独立导航 `#services`（中文「AI 服务中心」/英文「AI services」），桌面侧栏与移动底部栏；保留全局播放宿主与 dock。

`scripts/services-accept.mjs`（`npm run test:services`）在 Chromium **156.0.8078.159** 真实操作并保存证据到 `docs/evidence/if2/`：

- 截图（10 张）：
  - `01-services-empty.jpg` 空状态/入口
  - `02-services-list.jpg` 桌面服务列表、能力/来源标签、默认与检测状态、配置面板
  - `03-services-credential.jpg` 本机凭据已保存状态（不显示密钥）
  - `04-services-error.jpg` 未配置凭据的授权错误与修复建议
  - `05-services-local-only.jpg` 完全本地模式与远端探测禁用
  - `06-services-add.jpg` 添加服务来源目录
  - `07-services-dark.jpg` 深色主题
  - `08-services-english.jpg` 英文界面
  - `09-services-mobile.jpg` 移动列表（390×844）
  - `10-services-mobile-editor.jpg` 移动配置面板
- `results.json` 记录检查项、浏览器版本、请求与截图字节数。
- 通过的真实操作：进入服务中心；添加本地测试服务；编辑名称/重试并保存新版本 v2；本地测试连接（零网络）；设置 translation 默认；切换能力筛选；添加 OpenAI 兼容服务并在无凭据时测试（零网络，显示 authorization_required）；保存 `persistent` 本机凭据并确认页面不显示明文；刷新后恢复服务与凭据状态；添加浏览器原生服务并检测（零网络）；复制服务（不复制凭据）；删除副本；禁用/启用；设置第二个能力默认服务（proofreading→OpenAI）；完全本地模式禁用远端测试；主题浅/深切换；中/英文切换；移动视口无横向溢出；F-B 真实音频播放期间 3 次进入/退出服务中心。
- 播放连续性实测：`window.__gfAudit` mounts=1、controllers=1、closed=0、unmounts=0；F-B 播放状态保持 `playing`，状态 revision 在重复导航期间由 13 增至 18；最终手动暂停。
- 隐私/网络：整个服务端界面操作期间第三方请求数 0，网络请求 postData/URL 不含测试凭据哨兵；服务配置/凭据均只在本机 IndexedDB/sessionStorage 写入。
- 对话框：2 次确认（远端探测确认、删除副本确认）均按预期记录并接受。
- 视觉复核：桌面列表/凭据/深色/移动/添加等截图已人工查看，布局清晰、无横向溢出；移动底栏 8 项仍可用。

## 7. 自动化测试与命令结果

```text
npm run lint                              PASS
npm run typecheck                         PASS
npm test -- --maxWorkers=1                21 files, 274 tests passed（16.32s，单 worker）
npm run build                             PASS（player JS 281.97 kB / gzip 91.97 kB；CSS 59.12 kB / gzip 14.02 kB）
git diff --check                          PASS
node scripts/direct-probe.mjs --self-test SELF TEST PASS
npm run test:browser -- smoke             PASS（Chromium 156.0.8078.159）
npm run test:services                     PASS（Chromium 156.0.8078.159，10 截图，10 项检查）
```

新增测试文件：
- `tests/review-fixes-3.test.ts`（9 项）：4 项原始复现 + 付费/免费身份、8 类微任务竞争、预占释放边界、未知配额恢复与对账/保守计量、确定免费自动恢复、付费用户确认。
- `tests/service-center.test.ts`（13 项）：契约校验、CRUD/多实例/版本冲突、复制与凭据剥离、默认切换只影响新任务、禁用/无回退、本地模式、健康单条有界、白名单导出/导入禁用远端、凭据隔离/替换/删除/redact、适配器注册与错误脱敏、本地适配器各能力/取消/费用/语言、远端显式同意/凭据/无 transport 不伪造/429/401/500/超时/断网/模型/解析、自定义/LibreTranslate/MyMemory/浏览器检测、删除不触碰产物、远端任务取消。

## 8. 失败、中断及修复记录

- 基准代码 R3 四项复现全部失败，已保留 `/tmp/gf-review3-before.log`；修复后通过。
- `tests/profiles.test.ts` 付费预算旧断言与 R3-01 冲突：按规则明确修订并记录，其余 252 项断言保留。
- 服务中心纯逻辑首次失败：`updateService` 更新服务版本后默认引用旧 version 导致状态校验失败——修复为同实例默认随版本迁移（仍禁止替换提供商）；本地测试适配器同步返回导致调用者取消前已清理——增加一次 microtask 让取消可生效；测试重试次数元组断言修正；TypeScript 导入/精确可选属性清理。
- 浏览器验收首次失败：卡片测试按钮选择器匹配到卡片标题按钮（改为 exact）；`selectOption({label: /regex/})` 不支持（改为按文本查 value）；受控 checkbox 在异步保存前未更新（改为乐观更新并在保存失败回滚）；刷新后播放自然暂停（刷新后显式恢复 F-B 播放再执行连续导航验收）。
- 所有修复均保留原业务断言，无删除旧测试以换取通过。

## 9. 性能与资源计量

- 单 worker 全量单测 16.32 s（274 项）；较上轮 15.8 s 增量主要来自服务中心/适配器与 R3 新增用例。
- Vite 构建：player JS 281.97 kB（gzip 91.97 kB），CSS 59.12 kB（gzip 14.02 kB）；服务 UI 使播放器包体积增加约 78 kB（未压缩）。
- Chromium 验收与 smoke 串行执行，单浏览器上下文，结束关闭 context/browser 与本地静态服务器；未同时启动多组浏览器。
- 服务配置存储规模有界：服务 ≤64、健康每服务 1 条、默认每能力 1 条、无调用历史；凭据按用户主动创建数量存储（本机）。
- 本轮未做 RSS/堆/温度长时测量（NOT RUN）；未降低既有资源保护阈值。
- 截图总大小约 1.45 MB（逻辑文件大小，非内存）。

## 10. 未完成供应商接入与技术债务

- 真实 OpenAI 兼容、自定义 Endpoint、LibreTranslate 自托管、MyMemory 的端到端生产接入未在真实密钥/服务器上验证；官方托管为预留。
- 浏览器原生翻译仅能力检测，实际翻译执行、语言包下载/离线未接入。
- 服务中心 UI 尚未与制作任务队列/执行器联通（II-1C/后续），尚无真实生成任务面板；导入配置 UI 操作仅单元验证，未做浏览器自动化；登录账户切换的浏览器 E2E 未重跑。
- 凭据仅本机明文存储，未使用加密库；界面与文档已明确风险；后续可在不夸大的前提下评估成熟加密。
- 适配器重试为简单指数退避，未完整实现服务商 `Retry-After`/抖动；OpenAI 兼容响应解析与费用估算为最小实现；token 费用未知时返回未知。
- UI 编辑能力时会将所选能力同步到模型能力列表，可能高估具体模型能力，保存前仍受结构校验；后续需独立模型能力编辑。
- 无服务配置账户同步（按本地自治要求）；设备间需通过白名单导出/导入并重新配置凭据与远端启用确认。

## 11. 修改文件

- 契约：`packages/contracts/src/profiles.ts`、`service-center.ts`、`index.ts`
- 应用：`packages/application/src/budget.ts`、`direct.ts`、`service-center.ts`、`service-adapters.ts`、`credentials.ts`、`index.ts`
- Web：`apps/web/src/services.tsx`、`services.css`、`service-store.ts`、`blue.tsx`、`player.tsx`
- 脚本：`scripts/services-accept.mjs`、`package.json`
- 测试：`tests/review-fixes-3.test.ts`、`tests/service-center.test.ts`、`tests/profiles.test.ts`
- 证据：`docs/evidence/if2/`（10 张截图 + results.json）、`docs/evidence/PHASE_II_1B.md`、`docs/evidence/PHASE_II_PROGRESS.md`
- 规格/ADR：`docs/PHASE_II_1B_SPECIFICATION.md`、`docs/adr/0026-ai-service-center.md`、`docs/adr/DECISIONS.md`

## 12. 费用数据

- 本轮真实外部服务调用费用：**0 元**（未调用收费 API、未发真实付费/公共探测请求、未读取用户密钥）。
- 开发模型 Token/账单数据：本环境无法获取供应商账单接口，实际研发费用未知；未切换高价模型、未启动额外并行 AI 代理，预算参照为所有者设定的人民币 20–40 元（非硬限制）。
