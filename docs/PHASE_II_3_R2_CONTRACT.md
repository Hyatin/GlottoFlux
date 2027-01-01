# Phase II-3-R2 契约 · Staging 生命周期、媒体进度身份与恢复语义

状态：2027-01-01 接受，适用 ADR-031 + ADR-032。实现：`apps/web/src/audio-store.ts`、`apps/web/src/audio-workspace.tsx`、`packages/application/src/audio-source.ts`。浏览器证据：`docs/evidence/audio3r2/`、`docs/evidence/audio3v/`、`docs/evidence/phase-ii-v/`。

## 1. Staging 状态机

`staging` store 以 `mediaKey` 为主键；media 独立存于 OPFS `glottoflux-audio/<owner>/<mediaKey>` 或 IDB `blobs`（仅在 OPFS API 缺失/不可用时显式回退，记录 `storageDiagnostics=fallback:<reason>`）。

标记字段：`mediaKey, storage('opfs'|'idb_blob'), operation, state, ownerId, fence, createdAt, updatedAt, leaseUntil`。常量：lease 30s，心跳 10s，旧标记宽限 5min，单次清理扫描上限 64 标记。

| 状态 | 含义 | 允许进入方式 | 保留/清理规则 |
|---|---|---|---|
| `writing` | 写入者正在流式写媒体，lease 有效 | `stageMedia` 创建 ownerId/fence=1 | 有效 lease 永不清理；lease 过期可被原子认领为 `abandoned` |
| `verifying` | 写入完成，正在校验/准备提交 | 写入者心跳/`renewStaging` | 同上 |
| `committing` | 元数据提交中（预留显式阶段） | 写入者 | 有效 lease 保留；过期可认领 |
| `committed` | 提交完成但标记残留（崩溃窗口） | 正常提交事务直接删除标记；残留只可能来自崩溃 | 清理只删标记，**不删媒体**（已提交资产仍引用） |
| `cancelled` | 用户取消/中止 | 写入者/上层 | 直接可清理（不受 lease 保护），删除媒体并移除标记 |
| `failed` | 写入/提交失败，待重试清理 | `discardStagedMedia` 将 fence+1 并标记 | 直接可清理；删除失败则标记保留可重试 |
| `abandoned` | 清理者原子认领的回收态 | `cleanupStagedMedia` 在同一事务中 `state:'abandoned', ownerId:cleaner, fence+1, leaseUntil:now+30s` | 清理者随后删除媒体；仅 fence 匹配时移除标记；删除失败保留标记，lease 到期后重试 |

转换不变量：
1. **活动保护**：`listAudioBooks`/启动恢复/其他标签的 `cleanupStagedMedia` 对 `writing/verifying/committing` 且 `leaseUntil > now`（或旧格式 `createdAt + 5min > now`）的标记不认领、不删除媒体；被 `assets` 中任何已提交资产引用的 mediaKey 永不删除，仅移除残留标记。测试：`test:audio-staging` 活动中标记跨标签刷新 1→1、媒体字节保留。
2. **原子认领与 fence**：清理者先在一个 `staging+assets` 读写事务内扫描、判定、写入新 fence 的 `abandoned` 标记；事务外执行媒体删除；删除后 `clearStagingIfFence` 仅当 ownerId+fence 匹配才删除标记。旧写入者 heartbeat、提交事务（`verifyStagingInTx` 检查 ownerId+fence 后在元数据事务内删除标记并写入资产）或旧清理者均无法清除/覆盖新所有者标记；旧提交遇 `STAGING_OWNERSHIP_LOST` 回滚并只尝试按自身 fence 清理暂存，不会误删新 owner 文件（mediaKey 独立 UUID）。
3. **提交/清理竞争**：提交元数据事务（books/assets/chapters/subtitles/progress/staging）验证标记 owner+fence 并删除标记，与清理认领串行于 IndexedDB 事务。若清理先认领（fence+1）提交失败回滚；若提交先完成标记消失，清理不再扫描到该媒体。
4. **失败删除可重试**：`deleteMediaKey` 对 OPFS `removeEntry`（除 `NotFoundError`）与 IDB `blobs.delete` 错误不再吞掉；清理失败保留 `abandoned` 标记（lease 30s），后续恢复扫描在 lease 到期后再次认领并重试，直到成功。测试：阻塞目录导致首次删除失败，标记保留 fence+1；移除阻塞并过期 lease 后下一轮清理成功。
5. **终止状态**：`cancelled/failed/abandoned` 不受 lease 保护，可直接认领清理；`committed` 仅删标记；无标记孤儿媒体不自动扫全盘删除（有界扫描仅遍历标记）。

## 2. 媒体进度身份与迁移契约

规范记录字段（`AudioMediaProgress`）：
- 身份：`bookId, assetId, assetVersion?, chapterIndex, chapterId?, rangeIndex, rangeId?, rangeStartMs?, rangeEndMs?, structureRevision?`
- 位置：`offsetInRangeMs, absoluteMediaMs, playbackRate`；**不变量** `absoluteMediaMs = range.startMs + offsetInRangeMs`，`playbackRate ∈ [0.25,4]` 且不缩放媒体坐标。
- CAS 所有权：`revision, writerId, writerFence, leaseUntil`。
- 复核：`needsReview?`；UI 仅作为提示，不当成可信语义学习进度；`trustedAlignment=false` 不变。

恢复算法 `restoreMediaProgress(progress, chapters)`：
1. 若存在 `assetId`：优先匹配 `rangeId` 且 `range.assetId === assetId`。
2. 否则收集所有 `range.assetId === assetId` 的候选；若边界 `rangeStartMs/rangeEndMs` 精确匹配或 `(chapterIndex, rangeIndex)` 命中，优先选择；唯一候选直接恢复。
3. 多候选仅按边界提示选择一个并强制 `needsReview=true`；无任何匹配候选 ⇒ `needsReview=true, unresolved=true`，落在索引提示范围的偏移 0，**绝不静默恢复到另一资产/另一文件**。
4. 无 `assetId` 的旧记录只按 `(chapterIndex, rangeIndex)` 提示恢复，索引变化/越界/偏移截断或旧版「倍速乘过 absoluteMediaMs」异常均标记 `needsReview=true`。
5. 偏移截断至范围 `[0, end-start]`；`chapters` 为空返回 `unresolved`。

迁移触发与原子性：
- `saveAudioChapters`（合并/拆分/重排）在单事务 `books/chapters/subtitles/progress` 内重写章节（保留/补齐范围 `id`）、递增 `structureRevision`、用 `restoreMediaProgress` 迁移进度、对引用失配/章节变化的字幕轨道标记 `needsReview`，更新 chapterCount/titles/总时长。
- 资产替换/重关联/跨后端迁移在同一原子事务内重映射 ranges assetId、字幕 assetId/assetVersion、进度 `restoreMediaProgress`（兼容保留偏移；不兼容缩放 offset 并 `needsReview`）、book `structureRevision/revision`。
- 合并 A+B 后，原位于 B 的进度按 `assetId/range bounds` 恢复到 AB 章节的 B 范围（rangeIndex 1）与相同偏移，不按旧章节位置落到 C；测试 `test:audio-r2` 验证 12.3s 偏移保留。

CAS 与多标签：
- `claimAudioProgressOwnership(owner,bookId,writerId)`：无记录返回 revision0/fence1；同一 writer 保持 fence、revision+1；不同 writer 递增 fence、revision+1，写 `leaseUntil=now+5s`。
- `saveAudioProgress`：记录带 CAS 字段且现记录有 `writerId` 时，必须同时匹配 `writerFence` 与 `revision`；不一致返回 `STALE_WRITER`/`PROGRESS_CONFLICT` 且不写。旧格式（无 CAS）才退回 `updatedAt` 非回退守卫；不存在按最大进度合并或时间戳覆盖新记录。
- UI 每个标签页 `AUDIO_WRITER_ID` 独立；`persistProgressNow` 在 `owned=false` 时 no-op；`STALE_WRITER/PROGRESS_CONFLICT` 时设 `owned=false`、停止音频并提示「另一标签页已更新播放进度」；生命周期事件/焦点/关闭保存同样受 owned 约束。测试 `test:audio-r2` 验证新标签 fence=2 写后旧标签暂停保存被拒，DB 保留新标签偏移。

## 3. 替换身份语义

`classifyAudioReplacement` + `replaceAudioAssetFile`：
- `verified_same_content`：双方完整流式 SHA-256 相同 ⇒ `relink_same_asset / FULL_CONTENT_IDENTITY_MATCH`，更新旧资产存储/哈希，保留 assetId、范围、进度偏移。
- `user_asserted_same_content`：仅用户选择/断言、无完整验证 ⇒ 不是 verified，不产生 `FULL_CONTENT_IDENTITY_MATCH`；仅当旧源确实缺失且显式 relink_original/relink_asserted_same 时 `relink_user_asserted`。
- `different_content`：双方完整哈希存在且不同 ⇒ 不因 `userConfirmedSameFile` 覆盖为 relink；兼容则 `replace_compatible_asset/replace_new_recording` 新资产版本（新 assetId、supersedes、旧 supersededBy），不兼容需显式 `confirmIncompatible` 并缩放范围/needsReview。
- `unknown_identity`：缺哈希且无断言 ⇒ 默认 `replace_new_recording` 但若旧源存在必须显式四选一（不可静默 relink/删旧）。UI 展示「音源身份选择」四按钮；取消不改旧源。
- 全量哈希：`contentSha256Stream` 以 1MiB 分块对所有大小计算；导入时 ≤64MiB 预记录是调度策略，替换时旧媒体（存在时）与新媒体均全量流式计算，无 64MiB 正确性截断。摘要不一致即 `different_content`。旧源未自动删除：新版本原子提交成功后旧资产归档并保留 storageKey/媒体（除明确 relink 旧媒体在提交成功后 best-effort 清理）。
- 失败路径：损坏/零时长/哈希中止/OPFS 写入中止/IDB 元数据事务失败/提交前中止都会清理 staged 并保持旧资产/章节/字幕/进度原样；跨 OPFS↔IDB Blob 替换保留资产版本、范围、进度和归档旧源。

## 4. 恢复测量字段与误差定义

`scripts/audio-recovery-accept.mjs` 输出 `docs/evidence/audio3v/recovery-metrics.json`：
- 每倍速（0.5/1/1.25/1.5/2/2.5）记录：`beforePauseMediaMs`（暂停前媒体 currentTime）、`afterPauseMediaMs`、`pausedProgOffsetMs`、`pausePersistErrorMs = persistedOffset - (afterPauseMedia - rangeStart)`、`progBeforeOffsetMs`（关标签前 DB）、`progDbOffsetMs`（重开 DB）、`seekErrorMs = mediaAfterSeek - (rangeStart + restoredOffset)`、`firstPlayMs`、`firstContinuationErrorMs = firstPlay - mediaAfterSeek`、`stablePlayMs`、`assetId`、`rangeId`、`pausedAfterOpen`；同一速率另测页面 `reload` 字段（`reload.*`）。
- 完整浏览器进程重启：`restart`（DB 偏移、media 位置、rate、paused、errorMs）；异常退出 SIGKILL：`abnormalExit`（lastPersistedOffset、restoredDbOffset、mediaMs、paused、mediaErrorMs）。
- 非零范围：`nonzeroRange`（种入 range-1-1 [15000,30000] offset5000 ⇒ 期望绝对 20000ms；记录 openSeekError、rangeId/rangeIndex/assetId、prePauseMedia、persistedOffset/Absolute、persistContinuationError、assetMatch、needsReview）。

## 5. 资源守卫

**R3-02 纠正（优先于本段旧口径）**：Pi 阈值不变：`MemAvailable > 1GiB`、`temp < 75°C`、根盘可用 `> 5GiB`、swap 活动 `≤ 512 pages / 2s 观测窗口`。页大小由 `getconf PAGESIZE` 动态读取（本机 16384 bytes，不硬编码 4KiB）。守卫生效为双层且系统层始终参与：
- **系统层**：系统级 `MemAvailable`、温度、磁盘、以及 `/proc/vmstat` `pswpin+pswpout` 全局 swap 活动。活动增量按实际采样间隔归一化为 pages/2s（避免将数十分钟累计值直接与短窗阈值比较）；`swapUsed` 净变化（`SwapTotal-SwapFree`）与 swap 活动严格分列，不混用。共享主机短时全局 swap 活动/内存突发可触发系统层错误时保留有界来源诊断（仅 comm/pid/rss/swap，不记录命令行/私人内容）。
- **测试进程组层**（补充诊断/保护，不替代系统层）：被测 Chromium 进程树 RSS 与 `VmSwap` 净增量、Node 驱动 RSS、子进程数、活动媒体宿主数。
- 触发时停止当前重型浏览器任务/播放，等待系统连续稳定窗口后恢复续跑并顺延计划结束时间；不稳定则 exit 2 报告，不擅自降低阈值、不终止其他进程。具体实现/回归见 `scripts/lib/resource-guard.mjs` 与 `docs/evidence/PHASE_II_3_R3.md`。重型浏览器验收单 worker 串行运行，不用缩短/跳过测试掩盖。
