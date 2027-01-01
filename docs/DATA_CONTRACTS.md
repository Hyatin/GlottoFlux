# 数据契约 · Data Contracts

> [I-D-R.1 最高架构原则](ARCHITECTURE_PRINCIPLES.md) 优先于旧版。例外须新 ADR 和所有者确认。

> I-D-R 所有者修订优先适用 [ADR-019](adr/0019-client-first.md)。下文永久事件、历史旅程、永久曝光、服务端内容重放与历史压缩要求仅适用于旧版。私人内容归客户端，账户仅同步轻量最新状态、主动保存设置与累计值。保留运行时真实证据校验。

> GF-DATA · 0.2.0-baseline · 2026-12-27 · 规范性设计，未实现。
> I-A 已实现的契约子集及新增分页/事务接口见 [ADR-010](adr/0010-contracts-implementation.md) 和 [实施证据](evidence/PHASE_I_A.md)；下列原始基线草图不代表完整运行时已实现。

## 1. 标识、版本与坐标

内容身份 bookId 与 contentVersionId 分离；sourceDocumentId 原文件不可变，含 digest、原语言、来源和权限说明。锚点 anchorId 与 ordinal 一一对应于版本；边界 ordinal∈[0,N]，N 为书末哨兵。范围必须同版本、start<end；空游标不是范围。所有 ID 为非空不透明字符串；持久化记录显式 schemaVersion；版本修订不得覆盖旧版。整数采用 safe integer；外部输入先解析校验。文本范围采用 Unicode code point offset，EPUB 资源内部定位另标类型；媒体 ms 为原速时间，无变速映射污染。BCP 47 标签规范化但角色不依赖语言标签是否相同。

## 2. 核心实体草图（TypeScript，非可执行定义）

```ts
type Id = string;
type Digest = string; // sha256:<hex>
type Range = { contentVersionId: Id; start: number; end: number };
type Role = "target_full" | "native_full" | "native_support";
type SupportKind = "simplified" | "summary" | "explanation";
type Quality = "unreviewed" | "reviewed" | "rejected";
type ContentVersion = {
  id: Id; bookId: Id; sourceDocumentId: Id; sourceLanguage: string;
  anchorCount: number; chapterIndex: Id; manifestDigest: Digest;
};
type Anchor = {
  id: Id; ordinal: number; chapterId: Id; sourceLocator: Id;
};
type Structure = {
  id: Id; kind: "phrase" | "sentence" | "paragraph" | "semantic" | "chapter";
  range: Range;
};
type Track = {
  id: Id; version: Id; contentVersionId: Id; language: string;
  role: "target_full" | "native_full"; representationIndex: Id;
};
type Representation = {
  id: Id; version: Id; range: Range; language: string; role: Role;
  kind: "full" | SupportKind;
  trackVersion?: Id; textRef: Id; textDigest: Digest;
  quality: Quality; coverageKind: "full" | "reduced" | "explanation";
  provenanceRef: Id; contextRanges: Range[];
};
type Boundary = {
  ordinal: number; mediaMs?: number;
  status: "trusted" | "unavailable"; evidenceRef: Id;
};
type MediaAsset = {
  id: Id; version: Id; representationId: Id; representationVersion: Id;
  contentVersionId: Id; textDigest: Digest; mediaDigest: Digest;
  codec: string; durationMs: number; voiceRef: Id; synthesisParamsRef: Id;
  provenanceRef: Id; boundaries: Boundary[];
};
type LearningContext = {
  id: Id; localActorId: Id; bookId: Id; contentVersionId: Id;
  targetTrackVersion: Id; nativeTrackVersion: Id;
};
type Grain =
  | { kind: "phrase" | "sentence" | "paragraph" | "semantic" | "chapter" }
  | { kind: "count"; sentences: number }
  | { kind: "duration"; targetMs: number };
type Selector = { role: Role; supportKind?: SupportKind; representationVersion?: Id };
type Step = { id: Id; selector: Selector; count: number; rate?: number; repeatGapMs?: number;
  gapAfterMs?: number };
type Policy = {
  id: Id; revision: number; schemaVersion: number; grain: Grain;
  steps: Step[]; cycleCount: number; rates: { default: number; target: number; native: number };
  repeatGapMs: number; stepGapMs: number; cycleGapMs: number; unitGapMs: number;
  advancement: { kind: "auto" } |
    { kind: "explicit"; stepId: Id; allowReduced: boolean } |
    { kind: "review_only" };
};
type SwitchRequest = {
  id: Id; policy: Policy; requestSequence: number;
  when: "now" | "next_anchor" | "next_cycle";
  disposition: "cancel_pending" | "preserve_pending";
  approvedReplayPrefix?: Range;
};
type MediaSlice = {
  assetId: Id; assetVersion: Id; digest: Digest; range: Range;
  startMs: number; endMs: number;
};
type Job = {
  logicalId: Id; attemptId: Id; epoch: number; runId: Id;
  policyRevision: number; groupRange: Range; stepId: Id;
  cycleIndex: number; repeatIndex: number; slice: MediaSlice;
  primary: boolean; rate: number;
};
type StoryDisposition = "full_target"|"full_native"|"reduced"|"explicit_skip";
type StoryLedgerEntry = {
  id: Id; journeyId: Id; range: Range; disposition: StoryDisposition;
  evidenceEventIds: Id[]; policyRevision: number;
};
type Exposure = {
  id: Id; journeyId: Id; attemptId: Id; representationId: Id;
  representationVersion: Id; role: Role; assetDigest: Digest;
  startMs: number; endMs: number; effectiveWallMs: number; review: boolean;
};
type Checkpoint = {
  schemaVersion: number; contextId: Id; journeyId: Id; journeyStart: number;
  storyCursor: number; revision: number; runId: Id; epoch: number;
  activePolicy: Policy; pending?: SwitchRequest;
  status: "ready"|"playing"|"gap"|"paused"|"blocked"|"error"|"finished";
  focus?: { job: Job; confirmedMediaMs: number };
  cycle?: { range: Range; cycleIndex: number; stepIndex: number;
    repeatIndex: number; sliceIndex: number; primaryEvidenceRef?: Id };
  gap?: { kind: "repeat"|"step"|"cycle"|"unit"; remainingMs: number; totalMs: number };
  eventWatermark: number; writerFence: number; reviewCheckpointRef?: Id;
};
type OperationEnvelope = {
  schemaVersion: number; operationId: Id; actorId: Id; deviceId: Id;
  journeyId: Id; contextId: Id; contentVersionId: Id;
  localSequence: number; expectedRevision: number; kind: string; payloadRef: Id;
};
```

Policy 的树形中间表示由编译器产生，不需要用户编辑 JSON。未来嵌套策略扩展独立 schema；现有 schema 禁止未知节点静默解释。所有结构、数值范围、身份引用、语言角色、可信边界、唯一 stepId 验证在运行前完成；误差和缺失原因结构化。初期不要求所有语言都具备最细粒度资产；能力不足必须可观察。

## 3. 领域端口

| Port | 输入／输出语义 |
|---|---|
| ContentRepository | version、章/范围 → immutable manifest、anchors、structure、availability；按章读取 |
| RepresentationResolver | context、selector、range → ready(ordered representations/slices) / missing / unsafe_boundary / incompatible；纯解析，不发生成请求 |
| MediaRepository | asset ref/digest → 可播放本地 URL/流或明确错误；验证版本完整性 |
| Scheduler | checkpoint + immutable content window + validated policy + event → next state、commands、ledger delta |
| AudioAdapter | load/play/pause/seek/rate/stop，带 run/epoch/attempt token；回报媒体时间和有效播放证据 |
| Clock | 单调时钟、可暂停计时；virtual clock 可注入 |
| CheckpointStore | load + compare-and-swap 原子 commit（预期 revision/fence、状态、ledger、事件去重、outbox） |
| EventSink | 诊断事件，脱敏；不可替代事务 |
| SyncPort | pending operations / ack / pull / conflict 语义预留；游客使用 no-op/local 实现，不发网络 |

纯核心不依赖 DOM、Date.now、网络、浏览器数据库、TTS、随机 UUID。必要 ID 与时钟由宿主注入，或按规范确定生成；同一输入可重放。错误为类型化结果而不是默认回退。CheckpointStore 返回 committed/conflict/unavailable；失败不发送后续音频命令。UI 只订阅状态，不能直接修改 F 或提交音频完成。

## 4. 本地记录及索引

IndexedDB 设计 stores：books、contentVersions、chapters（version+ordinal）、tracks、representations（version+role+kind+range）、assets（digest）、policies、contexts、journeys、checkpoints（journeyId/revision）、storyLedger（journeyId+boundary）、exposures（attemptId+interval）、events（journeyId+sequence, eventId unique）、operations（deviceId+journeyId+localSequence, operationId unique）、writerLease、settings。元数据与媒体 Blob/静态 fixture 引用分离；同源浏览器存储配额、驱逐、隐私模式必须诊断。交易内仅执行本地数据库操作；外部音频/网络不可宣称同一原子事务。版本迁移保留旧数据或明确拒绝；导出/删除的后续完善不得泄露其他内容。

首版预置原创 F-A/F-B，禁止把商业小说上传仓库。用户导入阶段需数据授权、删除及生成外发确认；原文、暴露和密钥不进入公开诊断。跨设备操作预留以本地匿名 actor/device ID 为准，不等同账户身份；账户服务按认证会话授权，禁止用设备标识授权。

## 5. 一致性边界

持久化校验：F 必须由当前 journey 连续 disposition 推导；不能覆盖相同范围两次；同一事件/attempt 序号去重；一个状态提交对应单调 revision。播放命令只在本地提交后发出；崩溃重放命令可能造成安全重听，不保证物理音频 exactly-once，只保证逻辑提交不重复。资产 digest 不同不得直接续播旧 offset。内容迁移必须显式 anchor 映射及审查，无法映射时保持旧版本。

## 6. I-B-R 执行接口（ADR-012，替代上文对应草图）

运行接口位于 packages/contracts/src/session.ts。SessionScheduler.transition 接收已验证内容窗口、完整 Session v2 和输入。Checkpoint v1 只描述会话的一部分。Session 同时保存内容摘要、上下文、请求及回调水位、启动确认、缓冲、未完成区间的证据和曝光、恢复游标。未知会话版本须拒绝，不从裸 checkpoint 推断。

应用调用 prepareTransaction(book, previous, input, device)，对返回的 row 执行 SessionStore.commit，成功后才能发送命令。事务核对 journey、expectedRevision、writerFence、策略版本唯一性、证据事件及曝光的内容、账本连续性、会话及操作水位，原子写 session、策略、事件、两类账本、操作及 payload。commit 返回 committed、conflict 或 unavailable。load 只返回完整会话，重启另发 restore。validateSession 负责结构和内部一致性；存储层必须另查事实，内存参考实现从合法起点重算并比对写集。禁止将外部会话直接交给 reducer 当作已验证历史。

操作索引按 ADR-012 的设备和旅程联合范围。payload.data.intentVersion=1，含脱敏输入、manifest、策略版本、writerFence 及 eventRefs/storyRefs/exposureRefs。引用需与本地事务记录共同迁移，未来远端协议需显式获取依赖，不承诺单个 payload 可重建全书。compareOperations 区分重复、冲突、独立历史，不合并不同旅程。

## I-C-A · ADR-014

ADR-014 增补 ADR-012。账户内保留原始操作三元键。Session v2、同步协议 v1，历史独立于待上传队列。

## I-D-R 现行传输和本地格式

权威字段验证见 packages/contracts/src/stamp.ts、validation.ts 及 apps/api/server.ts。所有业务请求为同源 JSON POST。认证绑定 Cookie 和 X-Tab，已登录请求再核验 X-Account。服务端生成账户、会话标识和更新时间。未知字段拒绝。

|/api/ 操作|允许的请求体字段|
|---|---|
|register、login|version=1、name、password、device|
|profile、export、logout、delete|version=2|
|setting|version、scope、v、value，语言代码或策略|
|revoke|version、handle|
|exportPage|version、table 为 settings 或 stamps、after|
|pull|version、b|
|push|version、b、v、key、stamp、delta|
|settle|version、b、v、key、delta|

业务版本 2。状态 schema=1。b 是逻辑书 ID，edition 是语义版 ID，media 是本次音频集合版 ID。私人身份均为随机 UUID。单件音频 id、版本与完整性摘要只在本地。j 为当前旅程 UUID。cursor、intent 为非负安全整数，continuous 为布尔。active 为策略。可选 pending 含 id、when、disposition、policy 及可选 prefix 起点。group 包含 start、end、cycle、step、repeat、slice、at 及可选 offset、expected、wall。gap 包含 kind、remainingMs、totalMs。blocked 仅用于待生效阻塞。状态戳硬上限 128 KiB，常规目标 16 KiB。HTTP JSON 上限 2 MiB。

粒度参数为 kind 及适用的 sentences 或 targetMs。策略仅含 schemaVersion、id、revision、grain、steps、cycleCount、rates、repeatGapMs、stepGapMs、cycleGapMs、unitGapMs、advancement。步骤为 id、selector、count 及可选 rate、repeatGapMs、gapAfterMs。selector 为 role 及适用的 supportKind、representationVersion。rates 分 default、target、native。advancement 为 kind 及显式授权的 stepId、allowReduced。参数、角色、粒度和枚举由共享验证器限制，ID 禁用任意标签。delta 固定三元组，依次为目标全文、母语全文、母语辅助的有效墙钟毫秒。v 由服务端 CAS 管理，key 为冻结批 UUID。设备来自认证会话，播放 token、writer fence、安装路径、时间轴与内容摘要均不发送。

.gflux v1 为 4 字节大端无符号头长、UTF-8 JSON 头和按资产顺序拼接的 FLAC。头仅有 format、b、edition、media、title、author、book（manifest 和 texts）、lengths。长度 0 表示尚无该音频。文件最大 256 MiB，头 16 MiB，4096 个资产，单资产 32 MiB，10 万锚点，嵌套深度 24。不解压、不访问包内路径、不执行脚本。摘要用于本地完整性检查，不提供发布者认证。换语音须换 media，修改文本、翻译或分章须换 edition。版本一致性依赖包作者遵守生成规则，不能用文件名或原始 TXT 关联。

## I-D-R.1 最终数据生命周期

按 [ADR-021](adr/0021-practical-ownership.md) 覆盖历史永久保存要求。IDB 指当前浏览器 IndexedDB，SQL 指本账户 SQLite。数量按业务主键计，用户主动新增书籍、账户及策略单列。导出列指用户界面的账户导出。

|数据|用途|所有者|客户端|服务端|存储位置|保存频率|覆盖条件|数量上界|删除条件|账户导出|私人包|失效恢复|
|---|---|---|---|---|---|---|---|---|---|---|---|---|
|原文、各轨文本、私人元数据|阅读|用户|是|否|IDB private.books|导入|身份及版本校验|每身份每书一包|明确删书、处置或浏览器清理|否|是|原包重导|
|章、语义索引及对齐|调度|用户|是|否|同包头|同上|同版校验|包头 ≤16 MiB|随书|否|是|重新匹配 Edition|
|音频和可用性|渲染|用户|是|否|包内 Blob|导入或删音频|同版校验|整包 ≤256 MiB|显式删音频或书|否|可选|重导，媒体变更时弃偏移|
|本地书单|列书|用户|是|否|IDB private.list|随包|同书|每包一项|随书|否|仅元数据|重新导入|
|私人服务凭据、原始路径|未来提供者|用户|本阶段不收集|否|无|无|无|0|无|否|否|未来另行授权|
|公共示例|演示|项目|可缓存|静态站点|静态目录和 HTTP 缓存|按需|资源版|发布物及浏览器配额|缓存淘汰|否|可制作示例包|重新下载|
|采样、执行任务和 PCM|连续性校验|本机|仅运行时|否|内存|渲染时|当前代|当前资源与有界前瞻|停止、换书或关闭|否|否|重新加载和安全重听|
|诊断|定位失败|本机|仅运行时|否|内存|状态变化|先进先出|32 项|关闭|否|否|复现|
|Session 与校验头|恢复、计时|用户|是|否|IDB sessions、heads、meta|约 1.9 秒或边界、主动操作|租约及 CAS|每槽一个当前值|确认重置覆盖、删账户清缓存|否|否|校验或从已确认戳重建|
|本地租约与 Fence|写入仲裁|本机|是|否|IDB leases|约 3 秒|续期或接管|每槽一项|12 秒失效或释放|否|否|新运行身份|
|冻结包、尾差和队列|断网重试|用户|是|仅接受结果|heads、outbox|变化、发送|按 key 确认|各一份每槽|确认或主动处置|否|否|同账户重试|
|冲突分支与 carry|手动切换远端|用户|是|否|IDB meta|确认封存|下次明确封存|各一份每槽|覆盖或安装、清库|否|否|保留旧副本核验|
|书位戳和 CAS|接力|账户|恢复投影|是|SQL stamps|约 15 秒或关键动作|基版相同|每账户书一行|删账户|是|否|重取最新并匹配本机|
|时长|累计有效墙钟|账户或游客|未确认差值或游客总计|已确认总值|heads 和 stamps|有效曝光、确认|三类整数相加|各三值|用户明确清除|仅确认值|否|同一冻结包重发|
|操作确认和 floor|去重|账户|冻结 key|是|SQL receipts、stamps|成功写入|按设备替换|每书 32 加旧哨兵和单头|淘汰或删户|仅 stamps 内字段|否|不确定时阻塞结算|
|账户名和口令校验材料|认证|账户|不存口令|是|SQL accounts|注册|唯一账户|每户一行|删户|仅名称和 ID|否|重新认证|
|登录会话|鉴权|账户|HttpOnly Cookie、标签 ID|是|SQL sessions|登录|按标签|每次有效登录一条，24 小时限时，注册登录限流|退出、撤销、删户、过期按小时清|仅设备会话元数据|否|重新登录|
|临时离线资格|本标签恢复|本机|是|否|sessionStorage|成功登录|当前标签|一份，≤86300 秒|退出、关闭或过期|否|否|在线登录|
|安装 ID|设备关联|本机|是|认证绑定|IDB meta 和 localStorage 镜像|首次和修复|镜像服从 IDB|每安装一个，库内引用|清站点|设备元数据|否|修复镜像或生成新 ID|
|删除保护标志|防其他标签再入库|本机|是|否|localStorage|显式删户|按账户|每处置身份一位|删除失败、重新登录或清站点|否|否|核实账户再登录|
|界面、语言和主动保存策略|偏好|用户|游客语言和当前草稿|账户设置|localStorage、内存、SQL settings|主动保存|按 scope 和版本|每作用域一行|覆盖、清本地或删户|已保存项|否|登录获取|
|旧库隔离资料|安全升级|用户|已有时保留|已有时保留|旧表或旧仓|只读存量|不追加|迁移前规模|另行确认清理|否|否|隔离副本核验，拒绝猜测|

## I-E 版本兼容

[ADR-022](adr/0022-hierarchy.md)。Policy 1 可选 hierarchy 1。无层级时仍读写 Stamp 1，活动或待生效策略含层级时写 Stamp 2。group.frames 按从外至内的顺序仅含 start、end、cycle，当前叶路径由步骤索引决定。版本不符拒绝。旧客户端不能解释新戳，升级后再恢复，禁止回写空值。模式库见 contracts/src/modes.ts，settings.scope=modes，items 按显示顺序、hidden 使用内置序号、stars 使用内置序号字符串或自定义 UUID。只保存当前库和 CAS 版本，清空也保留版本。账户删除清理当前浏览器该账户的模式键，游客空间独立。

## I-F.1 补充

[ADR-024](adr/0024-semantic-player.md)及[定位、步骤显示与设置协议](PHASE_I_F_1_SPECIFICATION.md)约束客户端展示与同步。FR01–40 见[实施证据](evidence/PHASE_I_F_1.md)。

## 多源内容优先级修订

按[ADR-025](adr/0025-source-assets.md)及[Phase II 多源基线](CONTENT_SOURCES.md)，原始音频与文本同为一级来源。无须原稿，不要求重新合成。旧版文本前提仅适用于 v1 已处理内容包。

## Phase II-2 · 本地文本数据库（`GlottoFlux.texts.<owner|guest>`）

| Store | Key | 内容 | 边界 |
|---|---|---|---|
| `books` | `bookId` | `TextBookMeta`：标题/作者/语言/格式/能力/对齐状态/章节数/字符数/内容哈希/文件名校验元数据/本地封面 data URL/目录/版本关联/`revision`/`contentVersion`/`version`/`versionOf`/`duplicateOf`/时间戳 | 小型元数据；不进入账户同步/服务端；章节标题数组便于目录 |
| `chapters` | `${bookId}|${index}` | `StoredChapter`：标题、`targetText`、可选 `nativeText`、可选 `AlignmentLink[]`（target/native 字符范围、confidence、status、source）、`ignored`、`updatedAt` | 章节分块；按需读取；编辑只写当前章节 |
| `originals` | `${bookId}|${index}` | `{index, targetOriginal, nativeOriginal?}` | 保留原始来源，支持恢复/可追踪版本关系 |
| `positions` | `bookId` | `{bookId, chapterIndex, charOffset, updatedAt}`（实测约 112–113 bytes） | 独立于收听/学习进度；阅读翻页只写此 store |

导入使用单 IDB readwrite 事务跨四 store 原子提交；失败/配额异常整体回滚。备份格式 `TextBackup {schemaVersion:1, exportedAt, book, chapters, originals, position?}` 仅本地 JSON 下载/导入；重新导入可为已有书新版本关联（旧版保留独立记录）。`eraseTextData(owner)` 删除该 owner 数据库（账户删除调用）。

## Phase II-5-R / II-5A / II-6.0 数据契约补充
- 翻译任务所有权/运行状态：`TranslationTask.executionOwner/executionFence/leaseExpiresAt/heartbeatAt/operationIssuer/operationScope/nextOperationSequence/batchSummary/authorization/replanRevision`；`TranslationBatch.executionOwner/executionFence/dispatchState/operation`；`TranslationAuthorizationBinding`（owner/workspace/task/purpose/service/adapter/endpoint/model/selection/book/sourceRevision/fields/context/glossary/cost/budget/version/expiresAt/revoked）。
- 翻译规范化 IndexedDB v2（`GlottoFlux.translation.<owner>`）：`taskHeaders`、`batches`、`batchItems`、`documents`、`segments`、`undo`、`glossaries`、`candidates`、`cache`、`meta`、`authorizations`；旧 `tasks` 保留用于迁移保护；`eraseTranslationData` 设 tombstone 阻止迟到写入重建。
- 预算持久契约：`gf-translation-budget:<owner>` 保存 `BudgetLedger` 有界快照（limits/dayKey/monthKey/watermarks/uncertain reservations）；`gf-translation-budget-limits:<owner>` 保存限额；`withOwnerBudgetLock` 跨标签互斥。
- 跨语言对齐：`AlignmentWork/AlignmentEdition/SemanticAnchor/AlignmentGroup/AlignmentRevision/ChapterAlignment/AlignmentTask/AlignmentEvidence/AlignmentReviewState`；对齐修订只存锚点（chapter/paragraph/sentence/offset/textHash/ordinal）与版本/状态/证据，不复制原文；IndexedDB `GlottoFlux.alignment.<owner>` 存 works/editions/heads/revisions/tasks/meta，修订有 CAS `revision` 与紧凑 undo。
- Phase II-6.0 仅契约：`ContentEntryPath/ProductionPriority/ContentAssetRole/ProductionAssetRef/ProductionInvalidationCause/ProductionInvalidationRules/ProgressiveWindow/ProductionJob/TtsProviderBoundary/ProgressiveSynthesisProvider/ProgressiveAuthorizationBoundary`。
