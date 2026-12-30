# 运行时行为规格

> [I-D-R.1 最高架构原则](ARCHITECTURE_PRINCIPLES.md) 优先于旧版。例外须新 ADR 和所有者确认。

> I-D-R 所有者修订优先适用 [ADR-019](adr/0019-client-first.md)。下文永久事件、历史旅程、永久曝光、服务端内容重放与历史压缩要求仅适用于旧版。私人内容归客户端，账户仅同步轻量最新状态、主动保存设置与累计值。保留运行时真实证据校验。

> GF-RUNTIME · 0.2.0-baseline · 2026-12-27 · 规范性实现约束，尚未实现。

## 1. 状态和排程

核心为确定性 reducer，状态与副作用分离。ready、playing、gap、paused、blocked、error、finished 为持久化状态；pending switch 为独立状态字段，switching 是短暂事务过程，不覆盖暂停意图。仅收到用户播放操作才开始/恢复音频；浏览器自动播放限制作为明确错误/提示。playing 可缓冲，不计有效曝光；error/blocked 暂停，等待用户重试或明确选择。章自动连续关闭时在当前章尾且该章义务完成后 ready/paused；书末 F=N 且剩余循环、复听、辅助均完成/显式取消才 finished。

分组从 F 懒产生，保留当前组实际范围直至完成或获准取消。编译次序：Partition → 每组 Repeat(cycleCount) → Sequence → 每步 Repeat(step.count) → Play(有序 MediaSlice)。多 asset 属于同一次 Play，不能额外插入逻辑 gap。未来父级后置 Play 标为 review/support；同组主步骤仅首次周期首次 step execution 有 primary 权利，提交连续范围而非整组一次性计数。循环索引为零基，UI 显示一基。不会预先展开整书；预取不超过 3 个媒体 job（含当前），循环与范围用迭代游标表达。

间隔选择按相邻实际任务分界：
- 同一步重复之间：repeatGap，step override 优先。
- 不同 step 之间：stepGap，前一步 gapAfter override 优先。
- 相同组的不同 cycle：cycleGap。
- 相邻分组：unitGap。
四者不叠加，多个 slice 内不另加；最后无下一任务不添加等待。暂停 gap 保存剩余，恢复从剩余继续；修改可兼容的活动 gap 时按新 total 减去已实际等待时长，最小 0。暂停不计已等待；休眠中时间不默认消耗。

初始工程防御值：step/cycle count 1–100；rate 0.5–2.5；gap 0–60000ms；count grain 1–1000 句；duration 1000–3600000ms；策略树最大 256 节点、深度 8；前瞻 ≤3 job。宿主支持区间更窄须显示能力限制、拒绝不可能参数，而非偷偷钳位；数量和阈值可经 ADR 调整。禁止空自然播放计划、非有限值、无推进自动循环、可导致整数溢出的结构。

## 2. 播放证据与进度提交

宿主每个 job 生成唯一 attemptId；所有回调必须携带 runId、epoch、attemptId、logicalId、asset digest、单调 event sequence 和有效媒体范围。core 过滤不匹配、重复、乱序已处理及暂停/seek 期间的虚假进度；事件水位需持久化。用户 seek 或异常造成非连续采样时不跨越缺口作确认，需从未完成边界或可靠 offset 重试。适配器使用活动播放状态、有效连续媒体时间与播放事件判定区间，时间采样误差与容差需实测；仅有 ended 或 position 跨过边界并不足以证明连续播放。全量区间证据不可用时保守恢复，不能宣称每个音节都听到。

核心接受媒体进度后，增量合并同一主执行的已确认连续区间；到可信边界且从 F 的必要前序已覆盖，产生 ledger item；不可拆组在结束完整证据后提交。随后更新 focus、循环状态、曝光和 F，在一次 CAS 持久化事务同时写事件幂等记录、ledger、checkpoint 与 sync 操作。事件处理失败停止后续命令；只从最后一致状态恢复。重复/辅助、已推进前缀重播记录曝光，但不推进 F；手动 skip 必须显式选择记录 explicit_skip。无媒体错误自动跳过。

## 3. 策略切换

| 请求 | 行为 |
|---|---|
| NOW + cancel_pending | 安全停止当前 attempt，保存确认进度；在 F 规划新范围，若存在同轨同资产匹配且主步骤可续，则从确认 offset 开始；跨轨或不匹配请求最小可信重听 |
| NEXT_ANCHOR + cancel_pending（默认） | 主播放结束当前可确认锚点/不可拆块；若正在非主复听，则等当前可确认边界或当前不可拆 slice，使用 F 而非 focus 生成下一主组；若处于 gap/ready/paused，在无需等待音频的安全点处理 |
| NEXT_CYCLE | 完成当前组的全部剩余周期（含主步骤及复习），再从 F 按新规则；若旧义务资源不足则明确 blocked |
| preserve_pending | 等价约束为完成旧组全部剩余周期；与 NOW/NEXT_ANCHOR 冲突时 UI 显示实际生效为 NEXT_CYCLE，不默默混合新旧策略 |
| restart scope | 独立临时 review 或显式反向 seek/新 journey；不能用配置切换按钮隐式回退 |
| 仅兼容参数变化 | 当前活动 job 可原位调速（同一 asset、同一 logical step 与作用范围），间隔可更新剩余；持久化新 revision 并保持 attempt 身份/事件校验一致。只要步骤/范围/身份变更就走完整事务 |

同轨续播要求相同 digest、表示版本、范围覆盖和对应主执行；若新策略指定在主步骤前执行新步骤，无法验证从 offset 满足新义务，则回到 F 的可信边界。无可用起点时不默认跳到下一边界、不自动跨过 F 前缀；提供明确 replay-prefix（标示实际范围及重听）或选择其他策略，前缀不重新推进；辅助范围更宽且可能泄露后文时明确禁止自动使用。

事务：验证请求 → 写 pending revision → 到选定安全点 → 停止旧尝试并同步保存最后有效证据 → 基于最新 F/旧周期计算实际新范围及第一 job 预检 → 若资源/边界不兼容，保留旧 active/pending 快照并 paused/blocked、展示继续旧策略/重试/显式回退；若成功，CAS 提交新 active、epoch+1、旧义务 cancel 或已完成记录、job 游标和状态 → 提交后启动新适配器命令。事务中途若失败，恢复旧一致状态并保持暂停；已提交后才遇到资源失败，则在新一致状态 blocked，不静默还原或前跳。旧 epoch/run 回调全拒绝。后续合法修订覆盖尚未应用的 pending（last valid intent wins），无效编辑不覆盖它；switch 锁内串行化请求。暂停时修改不自动发声。

## 4. 持久化与重启

初始策略：每次主边界、步骤/周期、设置、pause、seek、gap 切换均持久化；连续播放 focus/曝光每至多 1 秒采样一次候选 checkpoint（以实际宿主支持验证，不能宣称崩溃永久无损）。数据库写入异常时停在最近一致提交状态；连续音频允许先前物理播放但重启后保守重听。恢复先检查 schema/content/track/asset digest；用新 runId/epoch fencing 拒绝历史回调；默认 paused，显示上次一致位置及必要重听。gap 恢复剩余，不把关机时间当等待。重试新 attempt，不重复记同一逻辑完成。进度事件日志可按策略整理，但不能丢失 ledger、幂等水位、未同步操作或审计必要记录。

本地单写者：每 journey 同一浏览器同源只允许一个执行宿主。IndexedDB 事务 lease + fencing revision 为正确性依据，BroadcastChannel/Web Locks 如可用只辅助提示；第二标签只读，主动接管必须先持久化或显示旧会话可能重听，并使旧 fence 写入失败。过期 lease/休眠不允许两个有效写者；接管后旧音频尽力停止，不能承诺硬件立即无声。跨设备由 SyncPort 和服务端并发规则解决。

## 5. 事件最小集

PLAY_REQUESTED, PLAY_STARTED, MEDIA_PROGRESS, ANCHOR_COMPLETED, STEP_COMPLETED, GAP_STARTED, GAP_ENDED, PAUSED, POLICY_REQUESTED, POLICY_APPLIED, POLICY_CANCELED, SEEK_EXPLICIT, REVIEW_ENTER, REVIEW_EXIT, ASSET_MISSING, PLAYBACK_FAILED, CHECKPOINT_SAVED。事件序列由注入宿主及核心逻辑规则产生，墙钟仅诊断。日志记录 ID/版本/原因/区间而非用户全文。P1 review 保存完整主检查点、冻结 F 和义务，独立游标；退出恢复主检查点，新主策略从该检查点应用；异常关闭显式恢复 review 或返回主线。

## 6. I-B-R 媒体边界及 I-C 接口验收

按 [ADR-012](adr/0012-session.md) 执行。I-C 以下项目必须单独实测。

1. 片段只允许在 [startMs,endMs) 发声。旧 owner 在等待、暂停、阻塞、结束、恢复时收到 stop。stop 幂等且只控制匹配 token。连续同资产片段可 handoff(previous, token, slice, rate)，不得重新定位造成断音。适配器须在提交等待期间守住旧终点；无法安全衔接时停止并报告能力或失败。实测解码、丢音、重复、间隙、音高和边界误差。
2. 按旅程串行提交、串行 await 命令。stop 成功后方可 load/seek/play。任一失败停止剩余批次并回报当前任务错误。交接失败时同时确认旧物理来源停播。过期回调丢弃。事务失败或证据不可信须停播并从最后一致状态恢复暂停。
3. 每次 load、seek、handoff、缓冲恢复、原位变速后在确认 offset 发送 started。缓冲、跳点、暂停、单独 ended 均不构成曝光。变速前按旧速率提交已确认部分，之后重新确认。progress 的墙钟仅含活动播放时间，单样本和累计均须满足 ADR-012。真实浏览器须结合媒体状态、单调时钟、播放率和连续区间独立采证，测量采样抖动、系统中断、seek 和倍速边界，不能按期望时长倒填。
4. gap 用活动单调时间增量与预期 revision 驱动。暂停前结算，恢复重新定基，后台睡眠不自动扣减。验证计时器迟到、重入、暂停改参和跨刷新恢复。

## I-C-A · ADR-014

跨设备顺序拉取、服务端 CAS 和冲突暂停按 ADR-014。恢复先验证并换本地租约、运行身份，默认暂停。

## I-D-R 持久化时序

1. 媒体事件经串行队列、核心、租约与本地修订核验。仅在不产生媒体切换的连续进度中允许易失缓冲，距上次持久写不足 1900 ms 时合并。临界事件直接写入。崩溃重听从最后持久可信点开始，后台冻结不假定关闭事件一定交付。
2. 每书头和 Session 同事务替换。暂停、策略、生效边界和跳转均保存。写入失败停止媒体，旧回调不接管。新设备从版本适配后的状态创建新 run 和本机 fence，默认暂停。
3. 同步轮询约 2.5 s，活动书常规约 15 s。关键修改设 urgent。每轮另外检查公共书和轮转的一本私人书。失败保留冻结包及最新尾差。服务端成功并经 key、v 检查后才推进 ack。不得根据设备时钟、最大百分比或本地 writer fence 覆盖远端。
4. 同账户旧设备并发编辑时停止自动提交。用户可留在本地，或确认封存及重载远端。先校验去重回执并结算可归属时长，保留一个最近封存槽和必要的待传差值。无法证明幂等则阻塞。退出不删除待传变化。
5. 正常恢复不请求历史分页。升级原子性、冻结与中断处理按 [ADR-020](adr/0020-bounded-recovery.md)。本地热恢复不假定远端存在内容。旧媒体位置仅用于同版同媒体的可信片段。

## I-D-R.1 提交顺序

[ADR-021](adr/0021-practical-ownership.md) 的确认规则和离线矩阵优先。UI 只在本地原子提交后调度上传。暂停、系统 stop、显式跳转、终点立即尝试。策略确认合并 350 ms，切书与正常退出有 700 ms 等待预算。后台约 15 秒，不用网络时延驱动播放。发送未确认和新增尾差是不同值。隐藏也可触发上传，不能因此改变后台播放资格。关闭不是提交保证。

## I-E 层级运行

以 [I-E 规范](PHASE_I_E_SPECIFICATION.md) 为准。NEXT_CYCLE 等待最外组结束。精听进入时先持久化原主线安全暂停点，独立 review_only 运行只写核验后的累计时长。刷新从主线暂停点恢复。定时按本机截止时间或语义边界尽力暂停，冻结恢复时重新检查。预计时长不构成播放证据。

## I-F.1 补充

[ADR-024](adr/0024-semantic-player.md)及[定位、步骤显示与设置协议](PHASE_I_F_1_SPECIFICATION.md)约束客户端展示与同步。FR01–40 见[实施证据](evidence/PHASE_I_F_1.md)。
