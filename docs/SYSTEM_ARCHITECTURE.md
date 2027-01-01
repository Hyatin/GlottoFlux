# 系统架构

> [I-D-R.1 最高架构原则](ARCHITECTURE_PRINCIPLES.md) 优先于旧版。例外须新 ADR 和所有者确认。

> I-D-R 所有者修订优先适用 [ADR-019](adr/0019-client-first.md)。下文永久事件、历史旅程、永久曝光、服务端内容重放与历史压缩要求仅适用于旧版。私人内容归客户端，账户仅同步轻量最新状态、主动保存设置与累计值。保留运行时真实证据校验。

> GF-ARCH · 0.2.0-baseline · 2026-12-27 · 工程基线，未实现。

## 1. 架构原则

Web-first、逻辑优先、内容与播放解耦、local-first、可移植适配器。不是微服务优先；不依赖在线大模型生成才能播放。首版提供可选账户服务，不更改 MainWeb、CookWhat、ChronoGestalt 的端口、进程或发布目录。开发在独立仓库；树莓派 5 候选开发/静态服务宿主，Windows GPU 候选内容生产宿主；设备实际能力验收后才选择部署。游客静态 Web + 原创 fixture，无后台服务依赖。

```mermaid
flowchart TD
  U[Responsive Web UI] --> APP[Application controller]
  APP --> CORE[Pure policy compiler and scheduler]
  APP --> CONTENT[Content and representation ports]
  APP --> MEDIA[Media and audio ports]
  APP --> STORE[Checkpoint and event ports]
  STORE --> IDB[(IndexedDB local)]
  STORE --> SYNC[SyncPort local first]
  CONTENT --> FIX[Versioned chapter manifests]
  MEDIA --> ASSET[Versioned audio assets]
  MEDIA --> BROWSER[Browser audio adapter]
  PIPE[Future content pipeline] -.-> FIX
  PIPE -.-> ASSET
  SYNC -.-> CLOUD[Optional identity and sync API]
```

## 2. 模块及目录（目标结构，尚未创建）

| 路径 | 职责 |
|---|---|
| packages/contracts | schema、稳定领域类型、验证、版本迁移；无宿主依赖 |
| packages/core | 粒度拆分、策略编译、惰性 scheduler、reducer、证据/ledger 和状态机；无 DOM/网络/数据库 |
| packages/application | use cases、事务编排、资源解析、适配器生命周期、状态订阅和 operation envelope |
| packages/adapters | 浏览器 IndexedDB、媒体、时钟、fixture content、local SyncPort、诊断；虚拟实现供测试 |
| apps/web | React + TypeScript + Vite 响应式 Web，控件与可达性、文本、编辑器和当前/待生效状态 |
| fixtures | 原创 F-A/F-B/F-C，manifest 与对齐、质检来源及小规模合法音频 |
| tests | 跨模块集成、竞态/故障注入、端到端、真机验收和回放 |
| tools/content-pipeline | Phase II 预留，翻译/TTS/对齐/检查；不在首次 core 开发中构建 |

pnpm/npm workspace 选择 npm workspaces 初始默认（现有树莓派 Node/npm 环境，不引入额外包管理器）；TS strict，锁文件，Node LTS/ARM64 实际验证后固定工具链版本。Vitest 纯逻辑/适配器测试、Playwright Web E2E 为拟采用技术，安装和兼容性在 I-A 验证；未经核查不硬编码版本号。构建脚本应为 npm run lint/typecheck/test/build，测试分层，CI 不依赖外部付费服务。不要先引入数据库服务器、容器编排或 AI SDK。

## 3. 数据流和边界

导入/准备（未来）→ source 原文件 → immutable content spine → 独立全文轨道 + 可选辅助 → 审校媒体映射。播放控制 → validated Policy → partition/resolve → lazy Jobs → 音频端回调 → evidence/ledger → 事务检查点 → UI & future sync envelope。文本/音频缓存和用户策略存储分离；同一本书多个策略共用内容版本。应用控制器是唯一命令出口，UI 不直调媒体定位后推进状态。核心测试用虚拟时钟和故障注入，不依赖真实时间；真实 Web 音频另做设备测试。

本地应用采用 HTMLMediaElement 为第一候选，通过端口隔离 seek 精度、playbackRate、preservesPitch、缓冲与中断；是否需要 Web Audio/其他宿主待真机证据。浏览器后台和锁屏、Media Session、PWA 缓存能力不保证；I-A 先作桌面/Android/iOS 可行性矩阵（有设备才测），无设备记 NOT RUN，后续按实际能力定义产品支持。缓存必须考虑 quota、驱逐和断网；静态内置 fixture 不等于保证全书离线。前端无外部 API 密钥。

## 4. 同步预留契约

从第一版即建立 actorId（本地匿名）、deviceId、journeyId、contentVersion、operationId、localSequence、expectedRevision、writerFence；事务 outbox 与状态一起写入；游客 SyncPort 不执行网络，仅记录待未来迁移的数据。账户 API 负责身份授权、幂等去重、按 journey 版本 CAS、拉取操作/快照及显式冲突状态。并发 seek、策略编辑、复习进度不能简单取更大 F；将两端旅程或冲突操作保留供用户选取/合并，最终协议需另行评审。曝光合并须独立去重，不覆盖文本/轨道版本；删除、权限、内容版本和设备撤销须有后续协议。I-A/B 只验证端口和 envelope 可用、离线不影响本地正确性，不宣称真正跨设备同步。

## 5. 安全、运维与规模

元数据按章分页，音频独立缓存，媒体完整性检查；长章调度用迭代器而非递归/整书展开。原文、音频、日志默认私有；仓库仅原创/合法 fixture；避免在日志中存储全文及个人行为细节。未来内容管线按任务去重、断点、费用和音频授权管理，生成失败不能破坏已有内容。服务接入前再制定 auth、CORS、路径校验、文件限制、恶意 EPUB、密钥管理、备份、HTTPS 和 Cloudflare Tunnel 方案；Phase I 不公开发布、不改变现有系统。资源预算、CPU/RAM、磁盘、边界误差从实际 Pi/手机/桌面测量，不能由架构图推断性能。

## I-C-A · ADR-014

游客沿用本地端口。注册用户经独立 apps/api 与 SQLite 通信，播放事务不等待网络。见 ADR-014。

## I-D 宿主增补

[分页恢复与分支](adr/0015-recovery.md) 沿用 Session v2。末页重读服务端版本，校验故事游标及完整快照规范序列化摘要，之后才在本地发布。登出、切书和接管不改变原操作生产者。[语音伸缩](adr/0016-pitch.md) 和 [后台能力](adr/0017-background.md) 均停留在宿主侧。合成大书按 [窗口 ADR](adr/0018-paging.md) 提供调度所需范围。核心不读取网络、浏览器时钟或数据库。

```mermaid
flowchart LR
  UI[播放器和策略编辑器] --> C[串行 Controller]
  M[系统媒体命令] --> C
  W[已校验章节窗口] --> C
  C --> R[语义 reducer]
  R --> L[IndexedDB 租约及 CAS]
  L -->|成功后执行| P[AudioWorklet WSOLA]
  P -->|代次及活动输出帧| C
  L -->|按书分批| S[账户同步]
  S --> A[API 书位 CAS 和 SQLite]
  A -->|分页事实| G[恢复栅栏]
  G -->|完整校验后发布| L
```

## I-D-R 运行依赖

```mermaid
flowchart LR
  User[Web UI] --> Controller
  Controller --> Core[Core / scheduler]
  Controller --> Speech[Speech / Worklet]
  Speech --> Source[ContentSource]
  Source --> Static[PublicDemoSource / HTTP]
  Source --> Private[LocalPrivateSource / IndexedDB Blob]
  Controller --> Library[SessionStore / IndexedDB]
  Library --> Sync[Client Sync]
  Sync -->|stamp + delta| API
  API --> SQLite
  API --> Contracts
  Core --> Contracts
  Library --> Contracts
  ProcessingPort -.-> Private
```

静态宿主可与 API 同进程，但 API 业务层无内容依赖。契约验证器只读输入，不读取应用状态或时钟。客户端负责内容可信度、解码、播放证明、暂停恢复和冲突处理。ProcessingPort 仅为类型端口，引用本地输入、输出、版本、进度回调、取消和恢复引用。远端任务另需 origin、approvedFields 和 consentRef，未安装处理器。

```mermaid
erDiagram
  accounts ||--o{ sessions : authenticates
  accounts ||--o{ settings : scopes
  accounts ||--o{ stamps : owns
  accounts ||--o{ receipts : acknowledges
  stamps ||--o{ receipts : "logical a,b"
```

SQLite 以 a 为账户外键，settings 按 a、scope 唯一，stamps 按 a、b 唯一，receipts 按 a、b、device 唯一。回执与书位使用事务关联。v1 迁移副本仅供离线核验。

## I-D-R.1 边界

客户端 ContentSource → 语义引擎与播放宿主 → 本地事务 → 合并同步 → 账户 API → SQLite v3。反向恢复只返回轻量状态。本地迁入仅在两个本源命名空间之间传递包。详见 [ADR-021](adr/0021-practical-ownership.md) 和 [生命周期](DATA_CONTRACTS.md#i-d-r1-最终数据生命周期)。安装身份、认证主体、逻辑账户书位、操作 key、媒体所有权各自独立。

## I-E · ADR-022

[层级调度与用户流程](PHASE_I_E_SPECIFICATION.md)。contracts 负责层级和模式的数据边界，core 的 plan、hierarchy、engine 负责预检、后继、估时及证据推进，application/resume 重建本地任务。Web Controller 串行化主线和独立精听，共用一个音频宿主。账户服务复用设置 CAS 和最新状态表，不接入内容库。

Phase I-F · [宿主与路由图](PHASE_I_F_SPECIFICATION.md) · [F01–F34](evidence/PHASE_I_F.md) · [所有者验收](OWNER_VALIDATION_I_F.md)

## I-F.1 补充

[ADR-024](adr/0024-semantic-player.md)及[定位、步骤显示与设置协议](PHASE_I_F_1_SPECIFICATION.md)约束客户端展示与同步。FR01–40 见[实施证据](evidence/PHASE_I_F_1.md)。

## 多源内容优先级修订

按[ADR-025](adr/0025-source-assets.md)及[Phase II 多源基线](CONTENT_SOURCES.md)，原始音频与文本同为一级来源。无须原稿，不要求重新合成。旧版文本前提仅适用于 v1 已处理内容包。

## Phase II-1C · 统一服务执行器（ADR-027）

```mermaid
flowchart LR
  UI[Service Center / AI Lab] --> Executor[Unified Service Executor]
  Pipeline[Future processing pipeline] -.-> Executor
  Core[Core scheduler · pure] --- Contracts[Contracts]
  Executor --> Contracts
  Executor --> Budget[BudgetLedger / operation identity]
  Executor --> Runtime[Realtime runtime guard + CAS meta]
  Executor --> Resolver[Local credential resolver]
  Executor --> Registry[Adapter registry exact resolve]
  Registry --> Adapters[Local test / OpenAI-compatible / DeepSeek / MiMo / local model / custom / LibreTranslate / MyMemory / browser-native]
  Adapters --> Transport[Browser fetch / Node HTTP test transport]
  Adapters --> Rate[Shared RateLimitStore + Retry-After]
  Executor --> Result[Result validation / settlement / redacted error]
```

服务中心 UI 仅调用统一执行器或适配器的连接探测；适配器执行前统一检查身份/授权、启用与版本、能力与语言、本地模式与显式同意、付费授权与预算、凭据、并发、取消、限流与幂等。核心调度器不引入网络、存储、时钟或浏览器依赖。服务配置以 IndexedDB per-owner 存储，`saveServiceCenter` 使用期望 revision CAS；跨标签页非涉密元数据镜像仅用于同步发送前运行时检查。服务中心页面在播放宿主只读标签页也可使用，不接管/重建播放宿主。浏览器原生能力只依据平台声明分类，当前无离线 Translator API 时明确 BLOCKED，不自动下载或回退远端。

## Phase II-1C-R · 执行器身份、生命周期与费用状态

执行器在首次异步等待前建立 AbortController/活动任务；请求指纹覆盖身份、工作空间、服务版本/provider/adapter/模型/参数/提示/术语/语言/文本或音频身份/音色语速等，仅保存哈希；缓存按身份与工作空间隔离，命中前重检运行时权限。预算账本以可选指纹与原始估算绑定 reservation 操作，重复/恢复/不确定/释放状态在发送前终止。费用严格区分 `estimatedMinor`、`reservedMinor`、`confirmedMinor` 与状态 `confirmed|estimated_only|uncertain|released`；只有 `costReceipt` 或显式计量依据确认实际；已发送但未确认的费用进入有界 `uncertain` 持有，须 `pendingCosts/reconcileCost` 显式核对（不自动释放复用、不伪造为 0）。付费/未知费用请求在适配器未声明供应商幂等时禁用自动重试；本地幂等不等于供应商幂等。

## Phase II-2 · 本地文本工作区（ADR-029）

```mermaid
flowchart LR
  Import[TextWorkspace Import] --> Worker[text-worker.ts]
  Worker --> Domain[text-content.ts 纯逻辑: 编码/EPUB/章节/清理/切句/双语/哈希]
  Import --> Store[text-store.ts IndexedDB per owner]
  Store --> Books[(books 元数据)]
  Store --> Chapters[(chapters 分块正文+对齐)]
  Store --> Originals[(originals 原始)]
  Store --> Positions[(positions 小记录)]
  Store --> Reader[窗口化 Reader]
  Reader --> Editor[人工文本编辑: 最小范围失效]
  Reader --> Align[人工对齐: 确认/解除/合并/拆分/重关联]
  TextWorkspace -.不重建播放宿主/不联网/不调用 AI.-> Player[Controller/Worklet 单实例]
```

文本领域保持纯函数（无 DOM/网络/存储/时钟依赖），Web 仅负责 Worker 调度、IndexedDB 原子事务、窗口化阅读与界面。文本库与既有 `.gflux` 私人语音库分离共存；账户删除清理账户文本分区。免费直连 P0 与本阶段独立，保持 BLOCKED。

## Phase II-3 · 原声音频（ADR-030）

不可变 AudioAsset（OPFS 流式 / IDB Blob 回退）→ MediaRange → AudioChapter/Track；字幕 SubtitleTrack 区分展示与可信切片；本地 HTMLAudioElement 单宿主（播放前暂停故事宿主，暂停释放资源）；独立媒体进度，不伪造语义锚点；文本关联仅顺序、未验证对齐；未来 ASR/对齐/翻译/TTS 经统一服务中心执行器，可跳过/复用/局部重做，当前不自动外呼。

## Phase II-3-R · 音频资产与播放运行时（ADR-031）

```mermaid
flowchart LR
  File[音频文件] --> Stage[staging mediaKey + 分块流式写]
  Stage --> OPFS[(OPFS 优先 / IDB Blob 回退)]
  Stage --> Meta[元数据事务: assets/chapters/subtitles/progress/books]
  OldAsset[旧不可变资产版本] -->|保留 supersededBy| Archive[(历史原版)]
  Replace[替换/重关联] --> Stage
  Replace -->|兼容| Meta
  Replace -->|不兼容需确认| Meta
  Runtime[PlaybackRuntime: generation/book/chapter/range/asset/rate] --> Range{range.endMs 边界}
  Range -->|下一范围/章节| Runtime
  Range -->|最终| Stop[保存并释放 src/objectURL]
  Runtime --> Progress[规范化 offset/absoluteMediaMs/assetId/rate 覆盖保存]
```

字幕信任分离：parsed → timeValid → displayable → userConfirmed → trustedSlices；`trustedAlignment=false`、`eligibleForSemanticProgress=false` 始终成立；换源/分章后 needsReview 重算。

## Phase II-5-R / II-5A / II-6.0 架构增量
- 私人数据生命周期：`apps/web/src/private-lifecycle.ts` 统一注册/清理/中止/登出/重试；账户删除与源书删除边界见 ADR-037。
- 翻译执行：规范化 v2 存储 + 租约/围栏 + 实时范围授权 + 持久预算/结构化操作身份 + 切服重新规划；播放核心仍不依赖翻译/对齐/生产模块（对齐工作区与翻译工作区懒加载）。
- 对齐：L0–L3 本地确定性引擎（语言无关结构特征 + 带状 DP）与可审校 Revision 工作区；L4/L5 仅接口、默认禁用；见 ADR-038。
- II-6.0：四条内容入口汇入统一语义窗口/资产账本；渐进优先级、失效规则、客户端所有权与未来社区边界（设计冻结，不实施批量 TTS）。
