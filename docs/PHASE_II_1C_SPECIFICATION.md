# Phase II-1C 规范 · 真实服务接入与统一服务执行体系

- 状态：实现完成（2026-12-31），证据见 [PHASE_II_1C](evidence/PHASE_II_1C.md)
- 关联：[ADR-027](adr/0027-unified-service-executor.md)、[DIRECT_SERVICES](DIRECT_SERVICES.md)、[ADR-026](adr/0026-ai-service-center.md)
- 基准：`17aa0692d4c807c7e8b130c56a933ed647be5929`（分支 `phase-ii/content-and-direct-services`）

## 1. 范围与门禁

本阶段完成 II-1B 评审修复 B-R01–B-R06 与 II-1C 可执行范围：

- B-R01 连接测试不得仅凭 HTTP 200 判定可用，必须区分网络、协议、身份、模型、能力与实际执行。
- B-R02 每次真实外部请求与连接探测及其重试前都必须重新检查实时运行时（本地模式、撤销、服务禁用、凭据删除、身份切换/登出、任务取消、配置版本变化）。
- B-R03 通用适配器遵守 `Retry-After`（秒与 HTTP-date）、共享限流、任务恢复、取消、网络错误与有界重试。
- B-R04 导入永不关闭本地模式，不自动启用远端服务、不导入或自动关联凭据，并先预览新增/覆盖/冲突/删除影响。
- B-R05 凭据生命周期：服务删除不误删共享凭据；独立凭据管理、共享引用显式解除、孤立清理、登出/账户删除处理；已生成内容保留。
- B-R06 两标签页并发配置编辑通过 revision/CAS 检测冲突，不静默覆盖配置或隐私选择，不保存永久配置修改历史。
- II-1C.1 统一服务执行器，核心调度器保持独立。
- II-1C.2 浏览器原生能力如实检测与分类，资源预检，不自动下载语言包/不自动回退远端。
- II-1C.3 在线/自托管适配器真实 HTTP 协议验证（隔离本地服务器/模拟供应商），免费直连 P0 保持独立。
- II-1C.4 AI 服务试验区：翻译、对比、复制、清除、取消、耗时/费用、TTS 试听、短音频 ASR 入口，不持久化私密内容。
- II-1C.5 服务中心体验优化：普通/高级视图、桌面/移动、明/暗、中/英；服务中心不重建播放宿主；试听与故事播放音频所有权分离。

不包含：真实付费供应商调用、真实用户密钥读取、公共接口压力测试、真实模型生成质量验收、II-2/II-3/Phase III、部署或合并 main。

## 2. 统一服务执行器

`packages/application/src/executor.ts`：

1. **解析**：按 `serviceId` 或能力默认服务解析；服务不存在、禁用、能力不支持、适配器未知/待接入均给出确定错误码；无静默回退。
2. **授权与隐私**：账户/身份/授权错误检查；远端服务要求 `localOnly=false` 与本次 `explicitConsent=true`；收费（metered）或未知费用要求 `paidAuthorized=true` 且预算请求必须带结构化 `operation {issuer,scope,sequence}`，否则 `PAID_NOT_AUTHORIZED` / `OPERATION_IDENTITY_REQUIRED`。
3. **凭据**：本地凭据解析器只在执行时读取；执行前检查撤销引用与缺失凭据（`CREDENTIAL_REVOKED`/`AUTH_REQUIRED`）；错误与结果不包含密钥；实时存在性镜像仅在每次重试前使用。
4. **预算与费用**：调用适配器 `estimateCost`；已知费用按账本预占并在成功后结算；未知费用只有在账本 `allowUnknownCost` 且付费授权时预占并显式返回 `{known:false, chargedMinor:null, reason}` 并释放未知占位，不伪造为 0；失败释放预占。
5. **并发与取消**：按服务串行/有界队列（`concurrency` 配置），支持 `cancel(taskId)` 中止信号贯穿传输；排队中取消返回 `CANCELLED`；`activeCount` 可观测。
6. **幂等**：稳定摘要包含任务、能力、服务版本与输入；相同 `idempotencyKey` 的并发/重复请求合并返回，完成结果有界缓存（默认 128）；响应 `duplicate=true`；适配器发送 `Idempotency-Key` 头。
7. **实时重检**：适配器 `runtime()` 每次尝试及发送前同步读取 `getState()`、`getRuntime()` 与跨标签页服务元数据；Web 端元数据来自 `readServiceMeta`/`credentialPresentSync`，绝不包含凭据明文。
8. **限流/重试**：共享 `RateLimitStore` 由执行器与适配器共享，429 `Retry-After` 记录于共享键；错误返回 `retryAfterMs`/`resumeAfterMs`。
9. **响应与错误**：校验响应能力与必要字段；适配器错误仅返回规范化代码/类别/可重试/修复建议与重试时间，不回显上游原文；执行器捕获异常统一脱敏。

## 3. 适配器协议矩阵

| 适配器 | 连接 | 协议校验 | 执行能力 | 凭证/同意 | 验证类型 |
|---|---|---|---|---|---|
| `glottoflux-local-test` | local | 本地配置校验；返回 `testOnly` | 9 类能力；合成返回真实 WAV 测试音；ASR 返回占位文本 | 无需凭据/同意 | 单元 + Chromium 本地 |
| `openai-compatible` | byok | `/models` JSON 内容类型、非空 id、所选模型存在、业务错误体 | `/chat/completions` JSON、choice/message/content 或 translation/text | 需凭据 + 显式同意 | 本地 `node:http` 真实 HTTP + Chromium 回环 CORS |
| `deepseek-compatible` | byok | 同上（独立适配器实例） | 同上 | 需凭据 + 显式同意 | 本地 HTTP 协议测试 |
| `xiaomi-mimo-compatible` | byok | 同上 | 同上 | 需凭据 + 显式同意 | 本地 HTTP 协议测试 |
| `local-model` | local | 同上，允许本地 HTTP Endpoint | 同上 | 无凭据；本地模式允许 | 本地 HTTP + Chromium Lab 翻译 |
| `custom-endpoint` | byok | 握手 JSON `{ok:true}`/`{status:'ok'}`/非空 models | JSON translation/text/choices | 显式同意；可选凭据 | 本地 HTTP 协议测试 |
| `libretranslate`（self-hosted） | self_hosted | `/languages` 非空数组且项含 code | `/translate` JSON translatedText | 显式同意 | 本地 HTTP 协议测试 |
| `mymemory`（受限） | client_direct | 复用严格解析，短句/每日额度估算 | 仅短句翻译；降级状态 | 显式同意；本地模式阻止 | 模拟 transport（本轮无真实外部请求） |
| `browser-native` | browser_builtin | 真实平台声明分类；不下载语言包 | 当前离线 API 不可用时返回 `PENDING_INTEGRATION`/阻止原因 | 本地模式仅允许 `available_offline` | 真实 Chromium 探测（BLOCKED） |

错误形态覆盖：文本/HTML 登录页、空 JSON、非法 JSON、空模型列表、缺失模型、401/403 凭据错误、200 内业务错误体、429 `Retry-After` 秒/HTTP-date、5xx 有界重试、超时、取消、连接中断、非 JSON、空译文、不支持语言、收费阻止、未知费用、本地模式阻止、未授权身份/版本/禁用/凭据删除/撤销。

## 4. 浏览器原生能力

- 探测脚本：`scripts/browser-native-probe.mjs`，证据 `docs/evidence/if2c/browser-native-probe.json`。
- 真实 Chromium 156.0.8078.159（Linux ARM64 headless）结果：`Translator` 未定义 → 浏览器原生翻译 `unsupported/BLOCKED`；`SpeechSynthesis` 存在但 0 voices → 不可用原因明确；`SpeechRecognition` 存在但未声明本地处理 → `remote_dependent/unknown`，不自动启动，不在完全本地模式使用。
- 资源预检：下载前要求磁盘 >2 GiB、空闲内存 >512 MiB（本次磁盘约 146.8 GB、内存约 2.5 GB 空闲，均满足），但因无离线 API 未触发任何语言包下载；真实 en↔zh 翻译样本保持 BLOCKED，不伪造结果。
- 检测模块区分：supported / unsupported / language_pack_required / user_activation_required / downloading / available_offline / remote_dependent / unknown；测试覆盖全部关键状态与完全本地模式规则。

## 5. AI 服务试验区与 UX

- 桌面/移动、浅色/深色、中/英文；浅蓝主色沿用设计系统变量。
- Tab：服务管理 / AI 服务试验区 / 凭据管理；视图模式：普通视图 / 高级设置。
- 普通视图显示用途、费用、可用性、数据是否离开设备、支持语言、默认服务、立即试用；高级设置管理 Endpoint、模型、API Key、提示词、并发、超时、重试、费用参数、凭据。
- Lab：内置英文/中文原样短句与手动输入；源/目标语言；服务 A/B 对比；独立显式授权；执行、复制、清除、取消、耗时/费用/额度信息；收费/未知费用服务不自动调用；错误原因与修复建议；不写入持久存储。
- TTS 试听：服务合成（本地测试音/已实现音频数据）与浏览器语音状态；语速应用；试听前暂停故事；停止/结束不改变故事游标/焦点/累计学习；无真实语音时显示不可用原因。
- ASR：短音频文件选择与本地测试适配器占位入口；非真实识别质量并明确标注；未实现服务显示原因；浏览器 SpeechRecognition 不自动启动且标注可能依赖远端。
- 播放宿主：Service Center 在普通播放标签页和 READ_ONLY 标签页均不重建、不接管播放宿主；普通导航复用单实例。

## 6. 隐私与安全断言

- 服务配置与凭据按 owner 命名空间隔离（游客 vs 账户 UUID）；导出白名单剥离 `credentialRef` 及密钥；导入不带入凭据、不启用远端、不关闭本地模式。
- 错误/日志/报告/截图中不出现密钥；测试使用非真实哨兵值。
- 关键操作显式确认：付费/未知费用连接测试、删除服务（默认引用需明确清除）、共享凭据解除、孤立清理、账户删除。
- 本地浏览器存储不加密；界面与文档保持该风险说明。


## 7. Phase II-1C-R 修订（ADR-028）

- 执行器在凭据读取前建立任务生命周期；取消覆盖凭据读取、排队、预算预占、限流等待、重试退避、发送前、传输中、响应解析与结果提交前；未发送的取消零调用并安全释放；发送后取消耗费未知保留待核对。
- 幂等键绑定请求身份指纹（身份/工作空间/服务版本/provider/adapter/模型/参数/提示/术语/语言/文本/音频/音色/语速）；显式同键不同输入或权限变化返回明确冲突/阻止；缓存有界且不同用户隔离；缓存前重新授权检查。
- 费用状态：`estimatedMinor`、`reservedMinor`、`confirmedMinor`、`confirmed|estimated_only|uncertain|released`。预计费用不显示为确认实际；实际确认需 `costReceipt` 或显式计量依据；发送后未知结果进入账本 `uncertain` 有界持有，必须显式 `reconcileCost`，不得自动释放复用；付费/未知无供应商幂等保证时禁用自动重试。
- 预算账本新增可选 `fingerprint`/`estimatedMinor`、`uncertain` 状态、`lookup`/`markUncertain`/`pendingUncertain`/`reconcileUncertain`；快照兼容旧数据。
