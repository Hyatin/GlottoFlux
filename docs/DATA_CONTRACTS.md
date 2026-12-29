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
