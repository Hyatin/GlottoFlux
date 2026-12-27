# GlottoFlux · 语漾 — 核心协议草案
> GF-PROTOCOL · 0.1.0-draft · 2026-12-27  
> 关联 GF-REQ。此文为拟议规范（PROPOSED），尚未实现、尚待所有者及工程评审。协议词 MUST/SHOULD/MAY 为实现候选的规范性约束。示例不是固定产品默认值。

## 1. 总体架构与不变量

目标是让同一版本的内容在任意合法策略下动态重组，而不是为每种策略保存独立成品。五个平面：
1. 内容平面（Content）：源文件、版次、稳定语义锚点与层级索引。
2. 表征平面（Representation）：目标语言、母语辅助及其覆盖映射。
3. 媒体平面（Media）：音频、时间戳、边界置信度、生成及缓存元数据。
4. 策略平面（Policy）：粒度、语言步骤、次数、速度、间隔、嵌套规则。
5. 执行/状态平面（Runtime）：队列、游标、主线推进、暴露、复习、持久化。

引擎不依赖翻译模型、TTS 供应商、宿主 UI、数据库和网络，外部服务通过适配器实现。

| 不变量 | 定义 |
|---|---|
| I1 内容身份 | 切换策略不得改写源文档、语义锚点、已选目标轨道版本 |
| I2 范围有效性 | 每个播放步骤都覆盖合法的明确语义范围，且引用已知表征和媒体 |
| I3 连续性 | 正常推进不能越过尚未满足推进条件的范围；主动跳转另行记录 |
| I4 不重复提交 | 相同事件、重试、旧队列结束回调不能重复推进主线 |
| I5 解耦 | 重复、辅助、复习、语速和间隔不增加内容长度；故事进度不等于累计音频 |
| I6 可重组 | 合法分组与已有音频缓存复用；缺资源时报告，不隐式调用全书合成 |
| I7 可解释 | 任何边界回退、跳过、未满足策略或失败都可通过状态/事件解释 |
| I8 有界 | 计划有限、分层嵌套无递归环、重复次数有界；长篇按需规划 |
| I9 质量诚实 | 无精确边界时不捏造时间戳；概括不冒充原文本/全覆盖 |
| I10 稳定恢复 | 同版本/策略/检查点恢复必须与规定的连续性一致，异常时用明确回退规则 |

## 2. 内容模型（Content Model）

### 2.1 主线锚点与区间

对某一内容版本，建立一个有限有序锚点轴 A = (a0, a1, …, aN-1)。每个 anchor id 在该版本内唯一且稳定，ordinal 仅作为顺序索引；不以当前分组、语言或音频文件编号作为永久 ID。锚点是可可靠对齐的最小语义单元，可为意群、子句或完整句；如果只能可靠定位句子，就不得假称更细粒度已支持。

统一使用左闭右开区间 [start, end)，0 ≤ start < end ≤ N，N 为书末哨兵。范围起点和终点是锚点边界；一个 anchor 表示其自身语义跨度，不等于一个词。每个源文档版次保持有序 anchor 列表，句子、段落、章节是范围索引，允许非严格树形表征；同一类别的主线结构范围应按序、不重叠（允许空标题等非正文元数据独立）。对话、意群、语义边界、强度/置信度可另外附注。

一对多/多对一：源句 S1 可能对应目标语两句，也可能目标语一句对应两个源句。语义锚点的粒度应选择可共同可靠定位的范围，而不是机械用标点符号建立 1:1 映射。需要多对多时，一个 representation span 可覆盖多个 anchors；一个 anchor 可有多个表征 span，按各轨内部文本顺序排列。若叙事翻译存在局部语序变化，不允许对齐系统仅按时间顺序假定细粒度切换安全。必要时合并不可拆块，并标注相关边界为不可用。

### 2.2 数据对象（示意，非 JSON Schema）

```yaml
schemaVersion: "0.1"
document:
  id: book_001
  revision: src_v1
  sourceLanguage: zh-Hans
  title: "An original test story"
  sourceDigest: "<hash of original bytes>"
  sourceRef: "<authorized storage reference>"
content:
  version: content_v1
  anchors:
    - { id: a001, ordinal: 0, sourceLocator: { start: 0, end: 15 } }
    - { id: a002, ordinal: 1, sourceLocator: { start: 15, end: 30 } }
    - { id: a003, ordinal: 2, sourceLocator: { start: 30, end: 45 } }
    - { id: a004, ordinal: 3, sourceLocator: { start: 45, end: 60 } }
  structures:
    - { id: ch01, kind: chapter, start: 0, end: 4 }
    - { id: p01, kind: paragraph, start: 0, end: 2 }
    - { id: p02, kind: paragraph, start: 2, end: 4 }
    - { id: s01, kind: sentence, start: 0, end: 1 }
    - { id: s02, kind: sentence, start: 1, end: 2 }
    - { id: s03, kind: sentence, start: 2, end: 3 }
    - { id: s04, kind: sentence, start: 3, end: 4 }
```

SourceLocator 须定义所用坐标（例如 Unicode code point offset 或 EPUB CFI/资源内部位置），不能混用字节/UTF-16/字符计数。原文完整保留；锚点映射修订使用新内容版本及显式迁移表，禁止标签复用导致含义变化。段落、章边界提取失败允许人工修订，不影响原始文件。句内锚点若不可定义，不可伪造其存在。

## 3. 非对称表征模型

### 3.1 语言与角色

sourceLanguage（原文）、targetLanguage（学习目标）、nativeLanguage（用户母语）三个属性独立。sourceLanguage 可以等于两者之一或与两者均不同。一个学习上下文绑定目标/母语及表征版本；未来支持多条目标轨道，但同一次主播放只使用明确选定的目标轨道。

表征以 role/type 区分：
- target/canonical：忠实、自然、稳定、尽量完整；不因播放策略或用户偏好的辅助程度自动降级成简写文本。
- native/faithful：忠实翻译（若母语为原书语言可引用原文）。
- native/simplified：不改变主要事实的简化。
- native/summary：指定范围的概要，信息损失允许但必须标明；不能声称已听过全部目标文字。
- native/explanation：语境、语法、词汇、文化等辅助，区分解释与原文事实。
- native/hint：关键词或简提示（建议）。
- none：不要求母语资源，是策略选择而不是空音频占位。

每个表示必须包含覆盖范围（anchor ID/ordinal range）、语言、角色、类别、文本资产/版本、生成来源与质量状态。内容质量人工校验和自动指标互补，不能仅凭模型输出即认定忠实或词义正确。生成概括或讲解时只取当前可见故事前缀与范围内内容；若需要前文背景，引用可追溯范围，禁止剧透后文。上下文用于质量，不扩大实际播放覆盖。用户选择中文概括而非中文原文，并不允许修改目标文本。

```yaml
representations:
  - id: en_target_p01
    version: 1
    language: en-GB
    role: target
    kind: canonical
    covers: { start: 0, end: 2 }
    spans:
      - { id: en_01, text: "She opened the window.", covers: { start: 0, end: 1 } }
      - { id: en_02, text: "A cold wind swept in.", covers: { start: 1, end: 2 } }
    quality: reviewed
  - id: zh_summary_p01
    version: 1
    language: zh-Hans
    role: native
    kind: summary
    covers: { start: 0, end: 2 }
    spans:
      - { id: zh_sum_01, text: "她打开窗，冷风吹了进来。", covers: { start: 0, end: 2 } }
    quality: reviewed
```

目标轨道的主线表示在其宣称的范围内应完整覆盖；概括组覆盖不是全细节覆盖。summary span 不可被任意截断成单句对应内容。用户切换至较细粒度时，解析器须查找同范围或边界可用的表示；若缺失则显式暂停/提示，允许用户改用忠实翻译、关闭辅助、扩大粒度或请求创建缺失表征。不能把跨范围概括当作逐句音频。新生成缺失表示与重新生成已有语音区分。

## 4. 音频模型及对齐

每个音频资产绑定表示 ID、内容版本、表征版本、文本摘要、voice/model 标识、TTS 参数、生成/授权信息、编码、时长、校验和。音频可采用段落级完整 TTS+强制对齐，也可采用小单元资产；首版可使用人工校验音频。自然语调优先依靠段落级合成与可靠时间定位，不强制逐短语单独 TTS。

```yaml
asset:
  id: aud_en_p01
  representation: en_target_p01
  representationVersion: 1
  codec: opus
  durationMs: 4800
  digest: "<hash>"
  timebase: milliseconds
  boundaries:
    - { anchorBoundary: 0, timeMs: 0, confidence: reviewed }
    - { anchorBoundary: 1, timeMs: 2100, confidence: reviewed }
    - { anchorBoundary: 2, timeMs: 4800, confidence: reviewed }
  voice: "<licensed voice identifier>"
```

同一资产中的时间边界必须单调、在时长内，坐标采用媒体原始时间（不是变速后墙钟）。对齐可使用人工、TTS timestamps 或强制对齐；不可靠或非单调对应边界标记 unavailable，不得用于精确切割。播放片段采用明确 [startMs,endMs) 的范围；宿主端 seek/时钟误差单独测量。多个资产桥接时保持顺序、缓冲与自然听感；用户间隔与音频本身静音应区分，避免无法说明的双重停顿。

缓存键建议基于 content version、representation version/digest、voice/model、合成参数；速度若采用运行时时间伸缩，不进入合成缓存键。策略粒度、重复、间隔和步骤顺序不得进入合成缓存键。不同 voice/文本版本是新资产，而非策略重组。已有媒体损坏/丢失可重建，但须单独记录原因。

## 5. 粒度与分组算法

分组函数 partition(contentVersion, startAnchor, scopeEnd, granularity, availability, durationBasis) 从指定边界按顺序产生范围。至少提供：
- phrase：最小已审校且可定位的意群边界（不可用则报告，不伪造）。
- sentence：句子索引；多句跨语不可拆块需标记实际粒度。
- count：N 个完整句或当前句后缀起算的句群，N 为正整数。
- paragraph：从当前位置到本段尾部，再按段分组。
- semanticDuration：目标时长附近找自然边界；非固定秒切断。目标时长的基准（目标原速或当前速度实际秒数）为 OPEN；原型建议目标轨道原始音频时长，避免改速导致分组不断漂移。
- section/chapter：从当前锚点到范围末尾，再按自然章节继续。

建议策略：给定目标 D，枚举候选端点，在语义完整、媒体可定位、范围非空、默认不越章的约束下，最小化 |duration-D| + boundaryPenalty；到章尾允许截短；若单个不可拆语义块比 D 长，则完整播放并报告偏差。tie-break 固定（例如优先强边界再靠前端点），保证确定性。边界罚权及候选窗需实测；不可自动宣称更科学。若可用边界不支持目标粒度，可提供透明回退，需用户接受。最大章尾、最小单元和语言资源约束必须优先于目标秒数。

所有分组从实际起点开始，不要求从自然段开头重新听。若当前锚点位于自然段内部，首组为剩余后缀。禁止跳到下一完整段；禁止默认补播已推进的前缀。用户明确要求重听则创建独立 replay/review。

## 6. 播放策略模型

策略是运行时数据（Policy），不是预生成 MP3。至少：
- id/revision/schemaVersion，granularity（类别及参数）。
- sequence：有序 steps；每步引用 role、language、representationKind、repeatCount、rate、gapAfter/repeatGap，包含推进意图。
- unitGap；语言切换间隔默认值；分别定义覆盖优先级。
- switchRule：何时生效及如何处理尚未完成的旧策略工作。
- future nesting：在父范围上执行复听或概括；必须是有限、可静态检查的树。

```yaml
id: commute
revision: 3
granularity: { type: count, sentences: 3 }
defaults:
  targetRate: 1.0
  nativeRate: 1.3
  stepGapMs: 800
  repeatGapMs: 400
unitGapMs: 1500
sequence:
  - { role: target, kind: canonical, repeatCount: 2, rate: 0.9, advancement: primary }
  - { role: native, kind: simplified, repeatCount: 1, rate: 1.4, advancement: support }
  - { role: target, kind: canonical, repeatCount: 1, rate: 1.0, advancement: review }
switchRule: nextAnchor
```

示例序列展开为 T1 → T2 → N → T3；repeatCount 指该步骤总执行次数，不是额外次数。用户另可定义完整周期重复规则；UI 需明确两者差异。rate 为正且在宿主支持区间内，建议初始 0.5–2.5×；间隔非负整数 ms，次数为有界正整数；关闭母语应移除母语步而非排入沉默片段。具体最大值 OPEN。每个有效单元至少一个可播放步骤；默认主推进步骤唯一（该步第一次有效覆盖即计主线，重复不再推进）；可选择显式纯母语主线但不得推断目标覆盖。策略若纯辅助/复习且无主推进，应显示不能自然推进或要求用户指定推进规则，禁止死循环。

优先级建议：step.rate > role默认 > 全局默认；repeatGap 用于同一步内部重复，stepGap 用于步骤间，unitGap 用于单元末尾。两类 gap 同时适用时只采用最具体规则，不叠加（除非显式组合）。最后一个步骤后的等待与 unitGap 不能重复计时。播放速度变化只改变音频时长，不改变语义锚点；用户设置的停顿采用墙钟时长。可区分目标/母语内外间隔及语速覆盖，不把用户锁在固定 EN/CN 切换方式。

嵌套示例（P1）：段落父范围 [s,e)，子级逐句执行 T→N→T，子遍历完毕后父范围目标复听一次；章节尾附概括。父后置步骤标记 review/support，不再次推进已经完成的主线。scope 必须跨完整实际参与范围（从中间开始默认只复听本次覆盖的后缀；整段重听需用户显式选择）。拒绝无限循环、零推进组合、越界嵌套、步骤/层级超过限制；限制数值待定。

## 7. 进度与播放状态（核心）

将“主线已经推进到哪里”与“现在在播放什么”彻底分离。

| 状态 | 含义 |
|---|---|
| storyFrontier F | 当前主线连续推进边界；[0,F) 表示在当前阅读旅程中按推进规则已完成或显式跳过并有记录；不等于全部听过 |
| focus P | 正在处理的语义锚点/范围、资产时间偏移与角色；复习/重复可在 F 之前 |
| coverage ledger | 按语言/表示、锚点和事件保存实际播放区间；播放时长、重听计数均与主线独立 |
| cycle state | 当前单元范围、策略版本、步骤 ID、重复索引、未完成步骤状态 |
| review checkpoint | 临时精听前的主线和循环检查点（建议） |
| learning state | 单词/难点/掌握和复习记录；不由 F 或播放次数自动等同 |

推荐规则：F 表示下一未推进边界，主推进步骤在每个可信锚点结束时逐个提交确认，而不是等整个 30 分钟章节结束才保存。已到达锚点内部但未完成者，F 仍指该锚点起点；P 保存精确媒体时间偏移，支持同轨继续。对于跨多个锚点且不可细分的完整概括，F 仅能在其可确认范围结束后提交（且前提是用户选择了该步为主推进或明确跳过）。支架、重复、父级复听不增加 F。流经 F 之前的复习不得回退 F；手动定位可建立新阅读旅程基线或显式 seek 事件，不把跳过范围记为目标暴露。实际选择“退回重读”时主位置可变化，但覆盖记录需保留。

内容进度百分比建议按固定版本的锚点/源文字符权重，无论策略变化均保持同口径；章内与全书显示可分开。不能将循环播放的墙钟耗时作为主位置，剩余收听时长只能标明当前策略估算。一个段落被读三次仍是一个段落的故事进度。

```yaml
checkpoint:
  schemaVersion: "0.1"
  bookId: book_001
  contentVersion: content_v1
  targetTrackVersion: en_v1
  journeyId: j1
  frontier: 1
  focus: { anchor: 1, assetId: aud_en_p01, mediaMs: 2500 }
  cycle:
    scope: { start: 0, end: 2 }
    policyId: commute
    policyRevision: 3
    stepIndex: 0
    repeatIndex: 0
  queueEpoch: 12
  status: playing
  checkpointSequence: 118
```

## 8. 实时策略切换事务

用户在任意时刻可发出请求。建议明确三个生效方式（待决策）：
- NOW：若同一音轨且仅调速，可原位操作；如切换语言/粒度，优先使用可可靠定位的当前锚点，回到当前未完成锚点开头作为安全下界，告知最多重听该锚点。无精确跨语映射时不得跳过或声称音节无缝一致。
- NEXT_ANCHOR：完成当前**可可靠定位**的锚点后生效；不可拆分块则等其结束并告知。默认候选。
- NEXT_CYCLE：完成当前合法单元的余下步骤与重复后生效。

切换发生在复听/母语辅助期间时，F 可能已在该单元之后。不能直接把正在播放的 P 当成下一主线 F。需明确区分：
1. preservePending：在旧范围内完成选定未完成步骤（保持旧范围），随后从 F 开始新策略；适合不想丢掉精听周期。
2. cancelPending：明确取消未完成辅助/重复，日志标记 canceled_by_policy；从 F 或未完成主锚点的安全位置开始新策略；不得把取消记录为“已完成”或“已听过”。
3. restartScope：用户明确要求按新策略重听指定范围，作为复习或显式定位；不默默回退主线。

当 F 位于当前主推进音频内部，保存 offset；同轨且兼容的新步骤允许从该 offset 恢复，跨轨无法对应时退到 F 锚点起点。只有在完成锚点时才推进；在途主线不能被辅助播放完成事件越过。切换粒度到章级从 F 播放章内后缀，不自动重听已完成部分。不得承诺零重复音节；“不无谓重听”指安全的最小、明确重听，不是忽略必要的语义重定位。

事务伪代码（行为规格）：
```text
onPolicyRequest(newPolicy, boundary, pendingDisposition):
  validate(newPolicy)
  create pending request with monotonic revision
  show active and pending policy
  at selected safe boundary:
    suspend playback and take consistent state snapshot
    persist valid completed anchor events and current offset
    resolve pending old steps explicitly
    epoch := epoch + 1
    discard stale queued callbacks (old epoch)
    bind new policy version
    compute resume scope from F plus explicit review/seek intent
    resolve existing representations and media
    if missing/incompatible:
      state := BLOCKED with reason and user choices
      persist snapshot; do not silently skip
    else:
      lazily construct remaining steps
      commit checkpoint atomically
      resume, or preserve paused state
```

并发请求：只接受最高单调 revision 或显式排队规则（拟议 last valid user intent wins）；在事务阶段中断时恢复最近一致检查点。取消/重试音频并非完成事件。旧 epoch 的 onEnd/seek 完成回调必须被拒绝用于修改新状态。用户在 paused 状态调整设置，不自动恢复播放。若只修改速度/间隔且能够保持当前 scope/步骤，允许轻量本地更新而不重建不必要队列；必须仍持久化策略版本。

## 9. 调度状态机及事件

状态建议：IDLE → READY → PLAYING → GAP → PLAYING；PLAYING/GAP 可 PAUSED；策略修改进入 SWITCH_PENDING/SWITCHING，成功回到原运行/暂停状态；失败进入 BLOCKED 或 ERROR；章末/书末 FINISHED。临时 review 可以叠加于主状态但不重写主检查点。用户 seek 是显式事件，保存原因。audio ended 只有在媒体资产/范围/步骤 token/epoch 正确且有效播放到预期边界时才可成为 completion。

队列元素包含：jobId、epoch、policyRevision、scope、role、representation/asset/version、media range、repeat index、gap、advancement intent。排程按需维护当前及少量前瞻单元；不把一整部小说所有步骤全部展开入内存。每组分配稳定的逻辑执行标识，事件去重；实际执行 token 区分重试。所有外部回调必须验证 epoch、步骤 identity 和版本。

事件类型：PLAY_STARTED、MEDIA_PROGRESS、ANCHOR_COMPLETED、STEP_COMPLETED、GAP_STARTED/ENDED、POLICY_REQUESTED/APPLIED/CANCELED、SEEK_EXPLICIT、REVIEW_ENTER/EXIT、ASSET_MISSING、PLAYBACK_FAILED、CHECKPOINT_SAVED。事件可使用唯一 ID、sequence、contentVersion、epoch；墙钟用于分析而非唯一排序。曝光记录来自确认播放的媒体区间，缓冲/静音等待不算目标语言暴露；多次复听分开计数。暂停时不推进语义或 gap（拟议 gap 恢复剩余时间；设备休眠时不默认自动跳过）。后台恢复、音频中断和设备时钟变化均需验证。

## 10. 临时复习与恢复（P1 建议）

在主播放任一位置进入 review：冻结当前主线 F、focus、scope、循环步骤、策略版本、状态；为复习创建独立子游标和明确范围，可使用临时策略但不提交主线推进。退出时恢复原检查点；若期间用户明确更新主策略，按切换事务从主检查点处理，不能把复习进度写回 F。崩溃恢复应提示正在复习或返回主线，不丢失主位置。复习暴露保留为 review 类别。

## 11. 持久化、版本、长篇和多设备

只要内容版本未变，状态检查点应能通过 anchor id 恢复。原型拟采用本地事务型存储；持久化 F、focus、step、repeat、epoch/snapshot revision、pending switch 和 review checkpoint；提交主推进与事件去重须原子。对于崩溃前最后一段未保存的 offset，可回退最近确认锚点并明确提示；绝不猜测已播放。写入频率、批量曝光日志和日志保留应通过测量确定。

内容/表征修订需显式映射旧锚点到新锚点；歧义须用户确认。恢复时检查 schemaVersion、contentVersion、targetTrackVersion、asset digest；兼容修改策略应正常恢复；不兼容数据停在上次可用版本并展示迁移/重选选项。不得仅用文本搜索首个重复句自动匹配旧进度。

长篇：建立按章分片的 manifest 及索引；仅加载所需章、边界和小规模前瞻；资源可通过内容哈希缓存；缺下一章时明确缓冲。切换到长粒度不能产生 O(全书长度×重复次数) 的内存队列。后续跨设备同步需携带 journey/设备/操作序号及版本；并发 seek、策略编辑、复习冲突禁止简单 max(F)；先实现单设备一致性再决定合并协议。

## 12. 平台适配与实现约束

引擎接口建议独立：ContentRepository、RepresentationResolver、MediaRepository、AudioAdapter、Clock、CheckpointStore、EventSink；纯调度层仅接受数据/事件并产生媒体控制命令。技术栈候选 TypeScript 独立引擎、React/Next.js 前端、Python/FFmpeg 内容生产、IndexedDB/SQLite 等；未经专项验证不锁定。树莓派可承担存储/服务，Windows GPU 可生成语音，但首版运行场所未定。HTML Audio/Web Audio、PWA 后台、锁屏、蓝牙控制、离线调度、变速保音高、无缝 seek 均须实际测。PWA 不保证平台所需能力，必要时更换 Android/iOS 宿主而不重写核心模型。

## 13. 待评审列表（不可静默定案）

P-OPEN-01：锚点最小粒度与人工/自动对齐标准；不可靠粒度的提示方式。  
P-OPEN-02：默认切换边界、默认 pendingDisposition、NOW 回退规则。  
P-OPEN-03：主推进步骤及纯母语/概括推进的用户授权语义。  
P-OPEN-04：semanticDuration 估算口径、边界罚权与跨章行为。  
P-OPEN-05：独立重复/父级复听范围、周期重复上限。  
P-OPEN-06：语速、间隔、音频边界误差、缓存及长篇性能标准。  
P-OPEN-07：存储和版本迁移、跨设备冲突方式、后台平台可行性。  
P-OPEN-08：母语辅助按范围生产、缺失时的 fallback 及真实性审校规则。  
P-OPEN-09：源文档文字修改与目标轨道再翻译的迁移流程。  
此文建议用于 Phase I 实现之前的技术评审，不得以“草案已写完”代表问题均已解决。
