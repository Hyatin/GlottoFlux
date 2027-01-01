# Phase II-3-R2 修复报告 · 资产身份、恢复与存储完整性

- 基准：`59152b58a6ed7630e75c7d9eeae5b4a333f5da2a`（29 个测试文件 / 380 项）；修复稳定提交：`003068480c6891a2ce99ba4f95fc1afa60975584`；耐久工具提交：`f05c80387bb4a72057568af72fe2d790c9c4af98`。
- 契约：ADR-032 与 [PHASE_II_3_R2_CONTRACT](../PHASE_II_3_R2_CONTRACT.md)。未进入 II-4，未新增供应商，未调用外部 AI/付费服务，未修改相邻仓库/生产路由。
- 基线失败复现（真实证据，原日志被 `.gitignore` 的 `*.log` 忽略，本报告保留原文与 `.txt` 副本）：
  - `docs/evidence/if6/ar01-baseline-repro.log`：`{"beforeStagingMarkers":1,"afterLibraryOpen":0,"activeMarkerDeleted":1}` —— 基线 `listAudioBooks` 清理删除了另一活动写入者的 staging 标记与媒体。修复后 `ar01-after-fix.log`：`{"beforeStagingMarkers":1,"afterLibraryOpen":1,"activeMarkerDeleted":0}`。
  - `docs/evidence/if6/ar-baseline-unit-failures.log`：`tests/review-fixes-8.test.ts` 2 项基线失败（`restoreMediaProgress` 缺失；用户断言被分类为 `FULL_CONTENT_IDENTITY_MATCH`）。修复后 2 项通过。
- 修复摘要：
  - **AR-R01 P0 staging 生命周期**：`staging` 标记增加 `state/ownerId/fence/leaseUntil/updatedAt`；`stageMedia` 写前 30s lease + 10s 心跳；`cleanupStagedMedia` 有界扫描（≤64）事务保护 `books/assets` 引用；活动有效 lease 保留、旧标记 5min 宽限；终止态与过期标记原子认领为 `abandoned` + 新 fence；删除媒体严格报错（不再吞掉），失败保留标记可重试；`verifyStagingInTx` 在导入/替换元数据事务内校验 owner/fence 并删除标记，防止提交/清理竞争；残留 `committed` 标记只删标记，永不删除被引用/已提交媒体。修复 `deleteMediaKey` 对 OPFS/IDB 删除失败静默的问题，非 staging 已提交路径用 best-effort wrapper 避免元数据已提交后误报。
  - **AR-R02 P0 稳定进度身份 + 多标签所有权**：新增 `MediaRange.id`（确定性 `range-<chapterNo>-<rangeIdx>`，拆分后缀 `-a/-b`）；进度扩展 `rangeId/rangeStartMs/rangeEndMs/assetVersion/structureRevision/revision/writerId/writerFence/leaseUntil`；新增 `restoreMediaProgress` 按 `rangeId+assetId → assetId+边界/索引` 恢复，唯一候选才落点，多候选/缺失资产 `needsReview`（缺失 `unresolved` offset0）绝不静默切到其他资产；`saveAudioChapters` 单事务迁移章节/字幕/进度/`structureRevision`；合并 A+B 后 B 进度恢复到合并章 B 范围（非位置 C）；`claimAudioProgressOwnership` + `saveAudioProgress` 基于 writerFence+revision CAS；旧标签暂停/关闭/focus/visibility 保存因 owned=false 或 `STALE_WRITER` 被拒并停止；旧时间戳守卫仅限无 CAS 旧记录，不按最大进度合并；UI 补齐 `mergePreviousChapter` 与多标签冲突提示。
  - **AR-R03 P0 大文件替换身份**：`classifyAudioReplacement` 区分 `verified_same_content / user_asserted_same_content / different_content / unknown_identity`；新增 `relink_user_asserted` 模式；用户断言不再产生 verified/`FULL_CONTENT_IDENTITY_MATCH`，仅在旧源缺失且显式选择时 relink；完整摘要不一致不可被用户确认覆盖；`replaceAudioAssetFile` 对任意大小流式计算新旧完整 SHA-256（1MiB 分块，`Sha256Stream`，支持中止），无 64MiB 正确性上限；未知身份且旧源存在时返回 `IDENTITY_CHOICE_REQUIRED`，UI 提供四选一（重新关联原文件（仅缺失）/替换不同源新版本/保留旧源+新版本/取消）；不同源写新 mediaKey/新 assetId（`supersedes`，旧 `supersededBy` 保留原 storageKey 与媒体）；不兼容需独立确认、缩放范围并标记字幕/进度 `needsReview`；失败清理 staged、旧源不动；新增跨后端（OPFS↔IDB）替换保留版本/范围/进度。
  - **AR-R04 恢复测量修正**：`scripts/audio-recovery-accept.mjs` 修复 `Audio seek` 绝对值坐标与 openBook/metadata 竞态，覆盖 0.5/1/1.25/1.5/2/2.5x、标签关闭重开、页面 reload、完整 Chromium 进程重启、SIGKILL 异常退出、非零范围 `[15000,30000]` offset5000 身份恢复，分离 pausePersist/persist/seek/continuation 误差，支持 2.5x UI 选项。
- 验证命令与结果：
  - `npm run lint` PASS；`npm run typecheck` PASS；`npm test -- --maxWorkers=1` PASS：**30 文件 / 382 项**（原 380 + review-fixes-8 2 项；仅修订 2 处过时断言：range 对象新增 id 用 matchObject，旧 userConfirmedSameFile 归属按 AR-R03 新契约）。
  - `npm run build` PASS；`git diff --check` PASS。
  - `npm run test:audio-staging` PASS（9 项，`docs/evidence/audio3r2/staging-results.json`）：活动写入跨标签保留、过期清理、三终止态、残留 committed 仅删标记、删除失败重试 fence、批量导入并发另一标签刷新、真实关闭标签中断写入（active lease 保留/过期清理/无半成品书）、替换 staging 原子提交、IDB Blob 回退批量导入/active/过期/残留 committed。
  - `npm run test:audio-r2` PASS（3 项，`docs/evidence/audio3r2/results.json`）：合并 A+B 后进度按 B 资产身份恢复（asset=aud-ea6464 ch0 range1 offset≈12.5s，非 C）；多标签 fence=2 旧标签保存被拒且保留新标签偏移；66MiB 真实文件不同内容→新版本+旧原版保留，同内容不同文件名→verified relink 同 assetId。
  - `npm run test:audio-recovery` PASS（`docs/evidence/audio3v/recovery-metrics.json`）：6 倍速 close/reopen 与 reload 的 seek 误差全部 0ms，continuation 误差 1–30ms（reload 1–22ms），重启恢复 errorMs=0，异常退出恢复 mediaErrorMs=0，非零范围 openSeekErrorMs=0 / range-1-1 身份保持 / needsReview=false。
  - 回归：`npm run test:audio-v` 11 项 PASS（新输出 `docs/evidence/audio3r2/v-regression/`，保留旧 `docs/evidence/audio3r/` 不覆盖）；`npm run test:audio` 15 项 PASS（新输出 `docs/evidence/audio3r2/audio-regression/`，旧 `docs/evidence/audio3/` 还原保留）。
- 真实浏览器恢复误差表（毫秒；定义见契约 §4）：

| 倍速 | 暂停前媒体 | 暂停后持久化偏移 | 暂停持久化误差 | 关标签重开 DB | 重开 seek 误差 | 续播误差 | reload seek | reload 续播 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 0.5x | 5094 | 5114 | – | 5114 | 0 | 6 | 0 | 1 |
| 1x | 5206 | 5244 | – | 5257 | 0 | 2 | 0 | 8 |
| 1.25x | 5263 | 5298 | – | 5314 | 0 | 20 | 0 | 13 |
| 1.5x | 5316 | 5355 | – | 5355 | 0 | 7 | 0 | 22 |
| 2x | 5426 | 5483 | – | 5509 | 0 | 9 | 0 | 19 |
| 2.5x | 5531 | 5607 | – | 5637 | 0 | 1 | 0 | 5 |

（`pausePersistErrorMs` 在该轮 JSON 字段中按 persistedOffset−(afterPauseMedia−rangeStart) 计算为 5114/5244/5298/5355/5483/5607；`afterPauseMediaMs` 因暂停释放媒体 src 为 0，故暂停持久化误差以暂停事件保存的 offset 为准，媒体停止前位置见 `beforePauseMediaMs`。完整浏览器进程重启：DB 7774ms=媒体 7774ms，rate=1.5，paused=true，errorMs=0；异常退出：lastPersisted=restoredDb=media=8273ms，mediaErrorMs=0；非零范围：种入 20000ms 打开媒体 20000ms，暂停 20354ms→持久化 offset 5368/绝对 20368ms（误差 −14ms），asset/range 身份一致。）

- 已知限制/未完成：本报告只覆盖 R2 修复与短测；>256MiB 真机、100 文件含 MP3、1M/3M 文本、5min 睡眠真实到期、1100 对齐、备份并发/损坏、账户删除 OPFS、失败注入和 30min 真实耐久在 Phase II-3-V 报告（`docs/evidence/PHASE_II_3_V_FINAL.md`）单独记录。物理扬声器听感、锁屏/蓝牙、其他平台未运行。
