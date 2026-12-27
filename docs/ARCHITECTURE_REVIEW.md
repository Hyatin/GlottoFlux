# GlottoFlux · 语漾 — Phase 0.1 架构评审
> GF-ARCH · 0.1.0-proposed · 2026-12-27
> 基于 PROJECT_CHARTER、REQUIREMENTS、CORE_PROTOCOL、ACCEPTANCE_CRITERIA 的设计评审。本文不覆盖原有 CONFIRMED 原则；冲突处为待批准修订建议。未实现、未实测。

> 历史评审记录（Phase 0.1）。现行实施语义见 [BASELINE](BASELINE.md)、[ADR](adr/DECISIONS.md)、[CORE_PROTOCOL](CORE_PROTOCOL.md)；本文中的候选默认值不再作为独立实现依据。

## 1. 评审发现与追踪
| ID | 风险 | 建议 | 关联 |
|---|---|---|---|
| AR01 | 语义锚点与共同可播放边界耦合，新增语言可能改变坐标 | 固定源内容坐标，轨道独立边界与多对多对齐 | GF-C03/A02; T05/T25 |
| AR02 | Frontier 混合阅读位置、连续完成和主动跳过 | Cursor 与 narrative ledger 分离；保留 frontier 为派生值 | GF-G01/G03; T19 |
| AR03 | 平面 sequence 无法自然表达跨粒度重复 | 有界策略树与惰性解释器 | GF-P04/P08; T29/T30 |
| AR04 | primary 首遍推进与周期完成存在歧义 | 分离推进提交、周期完成、待执行义务 | GF-G02; T12–15 |
| AR05 | NOW 跨轨切换可能遇到不可拆块 | 从未完成坐标解析安全覆盖范围；显式披露重听或阻塞 | T11/T25 |
| AR06 | 旧回调、重试、写入失败造成竞态 | 单写者 reducer、执行 token、epoch、原子 checkpoint | GF-N02; T20/T33 |
| AR07 | 大章单元仍可能产生巨大展开队列 | 游标式解释器、固定 job 数前瞻，不按单元展开量限界 | GF-N03; T37 |
| AR08 | 目标时长、重复与间隔口径不明确 | 原速目标媒体时长为候选默认；区分实际墙钟预算 | T04/T09 |
| AR09 | 缺辅助时隐式降级破坏用户自主 | 明确阻塞与用户授权回退；资源生成独立 | T23/T38 |
| AR10 | PWA 后台和精确切割未验证 | 平台 spike，宿主可替换 | T39/T41 |
| AR11 | F-A 同时规定每句一锚点和额外句内锚点，索引不一致 | 独立 F-A-phrase 夹具，不改基础 12 锚点 | T01–05 |
| AR12 | T09 算术正确但最后单元间隔是否存在须定义 | 仅下一单元存在时计 unitGap | T09 |

## 2. 架构
模块化单体、端侧独立 TypeScript 领域核心、异步内容生产。非微服务。依赖方向：宿主 UI → application → core；基础设施实现 core 定义的 ports；core 不 import DOM、React、数据库、HTTP、TTS SDK。内容生产输出不可变版本 manifest；运行时只消费已发布资源，不直接执行模型调用。
模块：semantic-spine, representation-resolver, boundary-resolver, granularity, policy, scheduler, progress, reducer。应用层协调用户命令、会话和副作用。适配器包括 AudioPort、ClockPort、ContentRepository、MediaRepository、CheckpointStore、EventSink。核心 reducer 为纯函数，异步 I/O 由宿主执行后回送事件。

## 3. 坐标与资源契约
CanonicalAnchor: contentVersion, id, ordinal, sourceLocator；固定版次内稳定，不随新增语言变化。Range=[start,end)，end=N 为书末哨兵。结构索引标注 source sentence/paragraph/chapter；目标语句子分组可另有显式 basis，不能把两者混同。最细语义切分是编辑决策，不承诺完美语言无关语义。
Representation: id, revision, role, language(BCP47), kind, textDigest, covers, ordered spans, quality, provenance。区分语义关联范围与实际完整细节覆盖；解释引用范围不等于已播放原文。非单调对应以不可拆 block 表达，禁止按线性插值伪造边界。
PlayableBoundary: trackRevision, assetId, anchorBoundary, mediaTimeMs, quality, availability。媒体原始时间为整数 ms；原始文本坐标明确 Unicode code point 或格式专用定位。BoundaryResolver 返回 exact / enclosing / unavailable；enclosing 必须披露超出范围及重听，若会剧透则禁止自动采用。多个资产允许组合；每个片段必须有明确实际范围。缓存键绑定文本 digest、语音、模型版本及合成参数；运行时速度、粒度、重复不参与。
版本：sourceRevision、contentVersion、trackRevision、assetDigest、policyRevision、schemaVersion 分开。迁移映射须显式，歧义不自动跳转。

## 4. 策略与分组
策略树节点 Partition(granularity,basis,child), Sequence(children), Repeat(count,child), Play(role,kind,rate,advancement), Gap(ms)。Conditional 仅未来扩展。Partition 在父范围内有序遍历；父后置复听不推进主线；默认范围为本次参与后缀。禁止环、空推进循环、非有限值、非法范围。Repeat count 为总次数。建议原型限制 depth<=8、repeat<=100、节点<=256、前瞻媒体 job<=3（候选，待压测）。大章不得整体展开；栈帧保存 nodeId、scope、childIndex、repeatIndex、partitionCursor。
分组先按规范坐标确定意图范围，再验证必需表征可播放性；不可切时返回诊断及可用替代，不静默改变粒度。N 句默认源结构句数（待批准）；可扩展目标语句数。时长粒度候选默认原速目标轨道时长，候选端点按绝对偏差、边界强度、固定 tie-break 排序；不默认越章。另设未来墙钟预算模式，考虑速度、重复、间隔；不得把两种口径混同。
间隔：repeatGap、stepGap、unitGap 互斥优先级，只有后续步骤存在才插入相应间隔；墙钟单调计时，暂停冻结剩余值。速度仅改变媒体播放速率。

## 5. 状态与推进
StoryCursor 是当前旅程下一主线边界；PlaybackCursor 是当前实际 asset、offset、scope、role；NarrativeLedger 记录 completed/skipped/revisited；ExposureLedger 记录实际播放媒体区间及语言/表征版本；ExecutionState 保存策略栈及未完成义务；LearningState 独立。原 Frontier 可作为当前旅程连续已处理前缀的派生值，不等于实际听过或最远访问位置。
默认候选：首个目标 Play 为 primary，完成可信边界即提交主线，余下重复与辅助仍为未完成义务；纯母语可由用户明确授权为 primary，不增加目标暴露。若母语先播但不是 primary，不推进主线。跳转记录显式 seek，不将跳过范围记为 exposure。复习冻结主检查点，不修改 StoryCursor；退出恢复旧策略或应用明确修改后的主策略。
主线提交要求事件 token 有效、实际连续播放证据覆盖要求范围、无未授权跳跃；单纯 seek/ended 不足以证明播放完成。曝光只记录实际媒体播放区间，不推断注意力或理解。部分播放不冒充完整语义覆盖。

## 6. 运行时事务
命令：Play/Pause/Seek/SetPolicy/EnterReview/ExitReview/Retry/SkipExplicit。事件：MediaStarted/Progress/BoundaryReached/Ended/Failed/GapElapsed/StoreCommitted。每个会话单写者串行处理，state revision 单调；外部事件携带 sessionId、epoch、jobId、attemptId、eventId；过期或重复事件不得推进。纯 reducer 输出 state 与 effects，媒体执行需幂等 token；checkpoint 与推进 ledger 原子提交后才允许依赖新状态的后续推进。持久化失败进入阻塞，不猜测完成。
状态分离 transport(idle/playing/paused/buffering/gap/blocked/finished)、intent(play/pause)、pendingPolicy、review stack；避免单一枚举组合爆炸。暂停态设置不自动播放。
切换候选默认 NEXT_ANCHOR + cancelPending（明确显示被取消的辅助/重复）；用户可选 NOW、NEXT_CYCLE、preservePending 或 restartScope。NOW 同轨仅改速保留 offset；跨轨从未完成坐标解析安全边界，不可靠时重听最小必要块或阻塞。切换在复听期间从 StoryCursor 继续，而非 PlaybackCursor。preservePending 需定义剩余义务的范围；若等待旧周期则实际生效时间延后，UI 明示。快速连续修改 last valid intent wins；取消旧 epoch 后不接受旧回调。恢复时仅采用最近一致 checkpoint，未保存部分允许明确重听。
检查点含版本、session/journey、cursor、策略栈、gap remaining、pending policy、review checkpoint、event watermark、revision。恢复默认暂停；同资产校验后续播，版本不兼容阻塞。多设备暂不实现，禁止 max(cursor) 合并。

## 7. 内容生产与部署
原文导入→结构解析→语义锚点→忠实目标轨道→母语辅助→TTS→对齐→质量审校→不可变 manifest 发布。每阶段可重试、记录来源/版本/成本，生成失败不发布伪造资源。按章上下文维护术语与人物一致性；辅助不得使用后文剧透。合法授权、原文私有、外部 API 传输需告知，凭证不入库。
建议 monorepo: packages/core, packages/contracts, packages/test-fixtures, packages/audio-web, apps/lab, apps/web（后续）, services/content-pipeline（后续 Python/FFmpeg）, docs。Phase I 先本地 TypeScript + Vitest + 浏览器实验台；IndexedDB 事务存储候选；生产后端 SQLite 与文件资源存储候选。Windows GPU 可承担后续生成，Pi5 可承担服务和存储；不要求 Pi 实时运行大模型。PWA 仅候选宿主，移动后台、锁屏、蓝牙、离线、音频边界需真机 spike。不得宣称已支持。

## 8. Phase I 分步门禁
I-A：contracts、纯 reducer、virtual clock、12 锚点基础夹具与独立 phrase/many-to-many 夹具；验证范围、策略、推进。
I-B：惰性策略树、切换、故障注入、checkpoint；10k/100k 合成锚点，前瞻 job 有界；随机事件轨迹可复现。
I-C：真实原创音频、web adapter、实验台；执行 T39 与黄金路径，记录实际 seek/边界误差、自然听感、缓存复用。
I-D：手机平台 spike、临时精听、预设、嵌套端到端；后台能力不足则决定宿主，不降低核心协议。
所有 P0 测试须通过；P1 延后项独立记录。新增测试：跨语言新增轨道不改 anchor；不可拆块切换不剧透；同一 ended 重放不推进；崩溃于 checkpoint 前后；超大章重复不展开；跳章不计曝光；暂停 gap 不流逝；最终单元无幽灵 gap。全部 NOT RUN。性能候选 P95 逻辑重规划<=100ms，音频边界误差 P95<=100ms，须明确硬件与测量口径，不能视为已达成。

## 9. 待所有者批准的 ADR
ADR01 固定源语义坐标与轨道边界分离；ADR02 cursor/ledger 分离；ADR03 策略树；ADR04 默认 NEXT_ANCHOR + cancelPending；ADR05 首目标推进、纯母语显式授权；ADR06 原速时长与源句数默认；ADR07 缺资源阻塞并提供显式回退；ADR08 本地 TS 核心、Web 实验台、后续宿主可替换；ADR09 暂定资源限制与恢复默认暂停。均 PROPOSED。批准后修订 CORE_PROTOCOL、REQUIREMENTS、ACCEPTANCE_CRITERIA 的相关条款并建立正式 ADR；本文件不宣称原草案已被替换。
