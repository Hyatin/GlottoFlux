# Phase II-4-R ASR 任务与转写事务一致性契约

状态：2027-01-01 实现并验证（ASR-R06/R07）。实现：`apps/web/src/asr-store.ts`、`apps/web/src/asr-runner.ts`；浏览器证据：`docs/evidence/asr/phase-ii-4r/store-consistency-results.json`。

## 1. 存储分区与规范化记录

DB：`GlottoFlux.asr.<owner>`（游客 `guest`，账户独立 UUID；owner 严格隔离），schema 版本 **2**；旧版本 1 `tasks`/`transcripts` 在首次访问时一次性迁移到规范化存储并清空旧记录，原任务/转写/撤销不丢失。

| 对象仓库 | 主键/索引 | 内容 | 说明 |
|---|---|---|---|
| `taskSummaries` | key=`taskId` | 任务元数据（无 `chunks`）+ 计数（pending/processing/done/failed/cancelled/cached） | 列表仅读此仓库，不加载窗口结果/正文 |
| `taskChunks` | key=`taskId\0chunkId`; 索引 `byTask`,`byReuseKey`,`byBook`,`byTaskStateIndex([taskId,state,index])` | 单个窗口状态/结果/顺序身份/`executionId`/`transcriptApplied` | 每窗口仅读写单个窗口记录 |
| `transcriptMetas` | key=`docId` | 转写元数据/修订/来源类别/计数（无正文） | 列表仅读元信息 |
| `transcriptSegments` | key=`docId\0segId`; 索引 `byDoc`,`byDocRange([docId,rangeOccurrence])` | 当前校订后的单个片段 | 自动追加/人工校订只写入变化片段 |
| `transcriptOriginal` | key=`docId\0segId`; 索引 `byDoc` | 原始识别快照（不可变、仅追加） | `restoreOriginalTranscript` 来源；不覆盖 |
| `transcriptUndo` | key=`docId\0seq`; 索引 `byDoc` | 有限人工撤销（最多 20 条，≤512KiB 预算） | 仅人工编辑写入；自动识别追加 **0** 条 |

- 自动 ASR 追加不写撤销栈、不序列化整本转写；人工撤销条目为紧凑差异 `{index, before, afterIds}`，兼容旧版全快照读取但不生成新全快照。
- `listAsrTaskSummaries`/`listTranscriptMetas` 不返回 `chunks`/`segments`/正文；`listReusableAsrChunks(owner,bookId)` 仅查询指定书完成的窗口；`getAsrTask`/`getTranscript` 按需拼接单个对象。
- 账户删除 `eraseAsrData(account)` 仅删除该 owner 的独立 DB；游客分区不受影响；任务/转写数据不进入账户 API/SQLite/同步 Outbox/服务配置。

## 2. 窗口执行与原子提交

1. **认领（claim）**：`claimAsrChunk(owner,{taskId,chunkId,executionId,now})` 在单事务读取任务元与窗口记录，仅当窗口 `pending` 且任务非 cancelled/complete/paused/waiting 时，将窗口置 `processing`、`attempts+1`、写入唯一 `executionId`，任务置 `processing`、`revision+1`。第二个标签页/执行者认领同一窗口返回 `CHUNK_NOT_PENDING`，不会重复调用模型。
2. **原子完成（commit）**：`commitAsrChunkResult(owner,{taskId,chunkId,executionId,result,now,applyToTranscript})` 在 **同一个 IndexedDB readwrite 事务** 中覆盖 `taskSummaries + taskChunks + transcriptMetas + transcriptSegments + transcriptOriginal + transcriptUndo`：
   - 校验窗口仍为 `processing` 且 `executionId` 匹配，否则 `STALE_EXECUTION`（迟到/过期执行结果不落库）。
   - 写入窗口 `done` + 结果 + `completedRange`、更新任务计数/状态/修订/完成时间。
   - 若任务目的非 `rerecognize`，在事务内读取最新转写元与该逻辑范围片段，按 R02/R03 规则生成片段差异，仅写入新增/变化片段与必要原始快照，更新转写修订；不覆盖人工确认/人工修订/原始字幕片段；不写撤销栈。
   - 任一 `put` 失败（QuotaExceededError/AbortError/事务中止）则整个事务回滚：窗口保持 `processing`、任务不完成、转写不半写入；调用方可重试同一执行。
3. **失败/等待/取消**：`failAsrChunkAtomic`、`requeueAsrChunkAtomic`、`setAsrTaskWaitingAtomic` 在单事务更新单窗口/元数据；`saveAsrTask(owner,task,{expectedRevision?,changedChunkIds?})` 保留修订 CAS；转写保存 `saveTranscript(owner,doc,{expectedRevision?})` 强制修订严格递增，过期 UI 文档返回 `TRANSCRIPT_CONFLICT` 而非覆盖新结果。
4. **迟到回调**：任务已取消后到达的窗口结果提交返回 `STALE_EXECUTION`；已取消窗口不被重新排队为 pending。
5. **并发人工编辑**：ASR 提交在事务内读取最新转写并保护 `userConfirmed/manualEdit/subtitle_import` 片段；与 UI 保存并发时 IDB 事务串行化，后到旧修订保存被 CAS 拒绝并重新载入。

## 3. 确定性本地恢复

- `repairTranscriptsForTask(owner,taskId)`：只读取本地已保存的 `done` 且有 `result` 但 `transcriptApplied=false` 的窗口记录，按逻辑顺序重建缺失/未落库的转写片段并追加原始快照，标记 `transcriptApplied=true`；**不调用模型/网络**；重复执行幂等（第二次 repaired=0）。
- 触发：面板加载时对本书已保留结果的任务执行修复；`runAsrTaskLoop` 开始前也先修复，避免重启后对已有本地结果重复调用模型。
- 测试证据：任务/转写缺失转写时从本地结果重建；Quota/Abort 注入回滚+重试；真实两标签页并发同窗口仅一个成功；刷新与完整浏览器重启恢复；账户隔离与删除；旧版 v1 数据迁移。

## 4. 性能与保留策略（ASR-R07）

- 100/1000 窗口真实 IndexedDB 测量（`store-consistency-results.json`）：单窗口 `claim+commit` 写 7 次小型记录（窗口/任务元/转写元/片段/原始快照等，约 5.2KiB/窗口，1000 窗口累计约 5.3MB 写入，不随窗口数重写整任务/整转写）；每窗口 P50≈4.1–4.8ms、P95≈7.8–8.7ms；初期/末期均值接近（约 5.1–6.0ms）。
- 100/1000 窗口逻辑数据量（任务摘要 ~0.76KB、窗口记录 ~86–887KB、转写元 ~0.3KB、当前片段 ~100KB–1.03MB、原始快照 ~93–953KB）；物理存储估计与完整重启后冷/热恢复时间见报告。
- 20 次人工编辑后的撤销历史 20 条、约 20.6KB、无全量快照；自动识别追加 0 撤销条目。
- 可回收历史：删除任务 `deleteAsrTask` 同时删除其全部窗口记录；候选比较仅保存在当前页面内存，不写入存储；失败窗口/结果可由任务删除或后续重新识别回收。
