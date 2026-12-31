# Phase II-1B · AI 服务中心规格

版本 1.0 · 2026-12-31 · 关联 [II 基线](PHASE_II_BASELINE.md)、[直连门禁](DIRECT_SERVICES.md)、[ADR-026](adr/0026-ai-service-center.md)、[证据](evidence/PHASE_II_1B.md)。

## 1. 范围

本阶段交付 AI 服务中心的领域模型、统一服务适配体系、本机凭据与隐私边界、本地存储生命周期、真实可交互 Web 界面及 R3-01–R3-04 评审加固。生产级供应商全通道接入、制作任务执行编排与 D07 产品链路属于 II-1C；本轮不调用收费 API，不发送真实私人内容或探测请求。

## 2. 领域模型

在既有三配置（AI Service、Processing、Playback）上扩展 `AiServiceProfile` 可选字段：`enabled`、`selectedModelId`、`timeoutMs`（1000–120000）、`maxRetries`（0–5）、`customPrompt`（≤4000，本机配置）、`customParams`（≤16 个受控原始类型键值）、`endpointUrl`（https，或仅回环 http；禁止 URL 内凭据/查询/片段；与 `endpointHost` 一致）。既有字段保留：`providerId`、`connection`、`capabilities`、`models`、`languages`、`credentialRef`（不透明本地引用）、`cost`、`limits`、`endpointHost`、`licenseRef`。

- 服务分类（既有 `Capability`）：translation、asr、synthesis(TTS)、segmentation、alignment、simplification、summary、explanation、proofreading。
- 接入分类（既有 `ConnectionKind`）：`client_direct`（授权免费客户端直连）、`browser_builtin`（浏览器原生）、`local`（本地模型）、`self_hosted`、`byok`（用户自有 API）、`official_free_tier`（官方免费额度）、`official_hosted`（平台托管预留）。
- 供应商目录 `PROVIDER_CATALOG` 仅提供元数据与集成状态（available/restricted/detect_only/needs_config/pending_integration），不代表实时连通。
- `ServiceCenterState`：`schemaVersion:1`、`revision`、`services ≤64`、`defaults`（每能力最多一默认，引用 id+version 且服务支持该能力）、`health`（每服务仅一条最新结果，更新配置/删除即清理）、`localOnly`。
- `ServiceHealth`：`not_tested / available / degraded / unconfigured / unavailable / unsupported / authorization_required / pending_integration / disabled / blocked`；只含安全静态错误与修复建议键，不含凭据或任意上游消息。

## 3. 生命周期纯函数（`packages/application/src/service-center.ts`）

- `addService`：校验 profile、唯一 id、容量上限。
- `patchService` / `updateService`：编辑必须 `revision = existing.revision + 1` 且 version 不同；否则 `SERVICE_VERSION_CONFLICT`；同实例配置更新时默认引用迁移到该实例新版本，清除旧健康记录，不替换提供商。
- `duplicateService`：新 id/revision=1/version，不复制 `credentialRef`。
- `serviceDeleteImpact` / `deleteService`：列出默认引用与 Processing Profile 引用影响；默认引用存在时必须显式 `clearDefaults:true`，仅清除不自动替换；不触碰外部产物/加工记录。
- 默认服务：`setDefaultService` 校验存在、启用、能力支持；`clearDefaultService`；仅新任务捕获，`captureServiceTaskBinding` 记录 `serviceId/version/providerId/connection/modelId/resolvedRevision/source`，禁用/缺失/能力不符/本地模式越权分别返回 `SERVICE_DISABLED`/`SERVICE_NOT_FOUND`/`NO_DEFAULT_SERVICE`/`CAPABILITY_NOT_SUPPORTED`/`LOCAL_ONLY_BLOCKED`，绝不回退到其他或收费服务。
- 模型：`selectServiceModel` 仅更新所选模型与配置版本，不触发重生成。
- 健康：`recordServiceHealth` 单条替换，不追加历史。
- 导出/导入：`exportServiceConfig` 使用 `SERVICE_EXPORT_WHITELIST`（排除 `credentialRef`）；`importServiceConfig` 白名单校验、远端连接默认禁用、清除指向禁用服务的默认、无凭据、无探测。

## 4. 统一适配体系（`packages/application/src/service-adapters.ts`）

统一端口 `ServiceAdapter`：`validateConfig`、`estimateCost`、`checkLanguages`、`testConnection`、`execute`、`cancel`、`normalizeError`；`createAdapterRegistry` 精确按 `connection:providerId` 解析，无未知回退。能力请求/结果类型保留独立结构（翻译纯文本；ASR 转写+时间段；TTS 音频引用/类型/字节；切分文本区间；对齐状态+锚点；辅助文本；校对文本+建议），不将 ASR/TTS 强压为聊天请求。

| 适配器 | 接入 | 能力 | 本轮实现/边界 |
|---|---|---|---|
| 本地测试适配器 | local | 全部 9 类 | **可运行**确定性本地输出，标记 `testOnly`，无网络，支持取消 |
| MyMemory 受限测试 | client_direct | translation | 复用既有请求/响应解析；测试需显式同意，本地模式阻止，无自动探测；长文仍 BLOCKED |
| 浏览器原生检测 | browser_builtin | translation | 仅检测 `Translator` 存在与 `availability`，不下载语言包；执行返回 `PENDING_INTEGRATION` |
| OpenAI 兼容 | byok | translation/simplification/summary/explanation/proofreading | 配置校验、模型选择、费用估算、`/chat/completions` 与 `/models` 请求构造/响应解析、重试超时/取消；仅 mock transport 验证，未用真实密钥调用 |
| 自定义 Endpoint | byok | 同上 5 类 | Endpoint 校验、JSON 请求/响应、显式同意、超时重试/取消；仅 mock 验证 |
| LibreTranslate 自托管 | self_hosted | translation | `/translate`、`/languages` 兼容请求/响应；仅 mock 验证，未连接真实实例 |
| 官方托管（预留） | official_hosted | 多能力占位 | `pending_integration`，不伪造成功 |

错误标准化 `normalizeServiceError` 将网络、超时、取消、429、401/403/402、4xx、5xx、配额、本地模式、配置/不支持等映射为稳定 `code/category/retryable/suggestion`；不回溯原始异常文本，避免凭据泄漏。

费用估算：free/free_quota 为 0 并按服务额度说明；metered 按字符/字节/音频毫秒/请求实际计算，token 数量未知时返回 `known:false`；unknown 返回 `known:false`，不伪装精确金额。语言覆盖按 profile/所选模型语言列表校验，缺失声明返回 `LANGUAGE_COVERAGE_UNKNOWN`。

## 5. 凭据与隐私边界

- `CredentialVault` 按 owner 分区（游客 `''` 与账户 UUID 使用不同命名空间）；`serviceNamespace(owner)` 与 `credentialNamespace(owner)` 分别隔离。
- 支持会话（`sessionStorage`/内存）与持久（IndexedDB）保存、替换、删除、清空；摘要只含 ref/mode/length，不返回密钥。
- 浏览器端本机存储为明文；不宣称加密、不使用 Base64 冒充加密；界面明确说明同源脚本可读取及清理站点数据的影响。
- 凭据永不写入 profile、账户同步、导出 JSON、公开内容包、错误消息、日志或截图；`redactSecrets`/`containsCredentialLikeValue` 作为防线。
- 所有网络探测只在用户点击并确认后发生；完全本地模式阻止外部调用/探测；免费失败不自动切换收费。

## 6. Web UI（`apps/web/src/services.tsx` + `services.css`）

- 独立导航 `#services`（AI 服务中心），沿用全局播放宿主：进入/退出不重建 `Controller`/`AudioContext`，F-B 播放期间底部 dock 保持。
- 页面：概览（免费/收费/本地/外发第三方计数）、完全本地模式开关、添加/导出/导入配置；服务来源目录（7 种预设，真实状态标签）；能力/来源筛选；服务卡片（名称、provider、版本、连接/费用标签、能力标签、默认标记、健康状态与修复建议、测试/启用/复制/删除）；各能力默认服务；费用、数据与安全边界说明；配置面板（名称、模型、语言、能力、Endpoint、费用类型与额度/单价、默认折叠高级参数：并发/超时/重试/速率/自定义提示词/自定义参数、本机凭据、最近检测、保存新版本）。
- 桌面双栏（列表+粘性配置面板），≤980px 单栏，≤820px 移动触摸布局（控件≥44px、无横向溢出）；浅/深主题与中/英文由现有全局控件切换。
- 测试连接：本地/浏览器原生无需确认；远端需显式确认（收费/未知费用提示费用），本地模式下按钮禁用；不存在自动探测。

## 7. 验收矩阵

| 项目 | 证据 |
|---|---|
| R3-01 付费结构化操作身份 | `tests/review-fixes-3.test.ts`；`BudgetLedger` 付费无 operation 返回 `OPERATION_IDENTITY_REQUIRED`；129 笔结构化付费快照重放被拒，累计 129 |
| R3-02 微任务竞争最终同步核验 | 嵌套 `queueMicrotask` 场景 transport=0，`LOCAL_MODE`；扩展 8 类实时状态微任务变化 |
| R3-03 预占后取消释放 | `reserveBudget` 内 abort 后 transport=0、`CANCELLED`、release 调用一次；handle/fallback 释放与异常安全 |
| R3-04 未知配额恢复 | `quotaUncertain`/`quotaUncertainSegments` 保留；默认 `QUOTA_RECONCILIATION_REQUIRED`；有限免费额度 charged 保守计量/not_charged；付费需 `userConfirmed+chargedMinor`；确定免费无配额自动恢复 |
| 服务 CRUD/多实例/默认/禁用/版本 | `tests/service-center.test.ts` |
| 凭据隔离/删除/导出脱敏/导入禁用远端 | `tests/service-center.test.ts` |
| 适配器校验/检测/超时/断网/429/取消/费用 | `tests/service-center.test.ts` |
| 真实 Chromium 界面 | `scripts/services-accept.mjs` + `docs/evidence/if2/` 10 张截图与 `results.json` |
| 播放连续性/单一宿主/无外发 | 同上：单 mount/controller，F-B 播放中 3 次进出，零第三方请求，零凭据泄漏 |

## 8. 未完成（II-1C 及以后）

真实供应商全通道接入与密钥实测、生产任务执行编排与 D07 服务链路、Prose/ASR/TTS 质量人工验收、账号切换的完整浏览器登录流程、浏览器本机持久化加密评估、服务配置导入 UI 浏览器自动化和长篇免费直连验收。上述均不得以本轮本地测试冒充通过。
