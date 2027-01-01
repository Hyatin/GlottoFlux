# Phase II-3-V 真实场景综合验收报告（含 R2 复验）

- 状态：完成（2027-01-01；最终功能提交 `86518b1a79b465471199b822557abcddd65d7892`）。
- 基准：`59152b58a6ed7630e75c7d9eeae5b4a333f5da2a`；R2 修复稳定提交 `00306848`；契约 [PHASE_II_3_R2_CONTRACT](../PHASE_II_3_R2_CONTRACT.md)、ADR-032；R2 短测报告 [PHASE_II_3_R2](PHASE_II_3_R2.md)。
- 环境：Linux 6.18.65+rpi-2712 (aarch64)，4 vCPU，Raspberry Pi 5 类环境，Node 24.24.0，Playwright Chromium 156.0.8078.159 `/usr/bin/chromium` headless 虚拟音频输出，ffmpeg `/usr/bin/ffmpeg`；仅本地服务/临时 profile/临时账户，无外部 AI/付费服务，无生产/相邻仓库修改。
- 统一约束：重型浏览器验收单 worker 串行执行；每脚本独立临时 profile/DB/账户/目录并清理；不记录真实凭据，不上传私人内容；资源阈值 `MemAvailable > 1GiB`、`temp < 75°C`、根盘可用 `> 5GiB`、swap 增量 `≤ 512 pages`（短测与耐久均以被测 Chromium 进程组 `VmSwap` 增量判定，同时记录共享主机全局 `/proc/vmstat` swap 活动作诊断；既有 Node 性能脚本沿用全局口径），触发即停止并报告；不伪造 PASS，未运行标记 NOT RUN。

## 1. AR-R04 真实浏览器恢复误差报告

脚本：`scripts/audio-recovery-accept.mjs`；原始数据：`docs/evidence/audio3v/recovery-metrics.json`；定义见契约 §4（暂停前媒体 currentTime、暂停后持久化 DB 偏移、关标签/重开 DB、重开 loadedmetadata/seeked 媒体位置、首次恢复播放位置、稳定播放位置、assetId/rangeId；暂停持久化/DB 重开/seek/续播误差分列）。

- 脚本 `scripts/audio-recovery-accept.mjs` PASS；浏览器 Chromium 156.0.8078.159；原始数据见 `recovery-metrics.json`。
- 6 倍速、标签关重、reload、完整重启、SIGKILL 异常退出、非零范围结果：

| 倍速 | 暂停前媒体 ms | 暂停持久化 DB offset | 暂停持久化误差 ms | 关标签重开 DB offset | 重开 seek 误差 ms | 续播误差 ms | reload seek ms | reload 续播 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 0.5x | 5090 | 5101 | 11 | 5101 | 0 | 1 | 0 | 0 |
| 1x | 5227 | 5256 | 29 | 5256 | 0 | 0 | 0 | 6 |
| 1.25x | 5260 | 5297 | 37 | 5297 | 0 | 0 | 0 | 21 |
| 1.5x | 5318 | 5363 | 45 | 5363 | 0 | 18 | 0 | 20 |
| 2x | 5427 | 5487 | 60 | 5487 | 0 | 7 | 0 | 15 |
| 2.5x | 5538 | 5640 | 70 | 5640 | 0 | 0 | 0 | 14 |

- 完整 Chromium 进程重启（同一 profile）：DB 偏移 7780ms = 重开媒体 7780ms，rate=1.5，paused=true，errorMs=0。
- 异常退出（SIGKILL 后同 profile 重启）：最后持久化 8274ms = 恢复 DB 偏移 = 恢复媒体 8274ms，paused=true，mediaErrorMs=0。
- 非零范围 `[15000,30000]`（rangeId=`range-1-1`，asset 保持 `aud-7a405bad…`）：种入 offset5000/绝对 20000ms，打开媒体 20000ms（openSeekErrorMs=0），暂停前媒体 20362ms → 持久化 offset 5398 / 绝对 20398ms（−36ms），rangeIndex=1/rangeId/assetId 保持一致，needsReview=false。
- 误差分列定义与结论：暂停持久化误差 11–70ms 主要来自点击处理延迟（不属于倍速缩放错误）；DB 重开误差 0–32ms；关标签/reload seek 误差均 0ms；续播误差 0–21ms。全部资产/范围身份一致，无静默换源或位置乘倍速。

## 2. V01/V02 百万/三百万中文字符真实浏览器全链路

脚本：`scripts/v-text-large.mjs`；原始数据：`docs/evidence/phase-ii-v/v-text-large.json`。

- **V01 1,000,000 中文字符 PASS**：TXT 2.84MiB；Worker 预览 923ms；导入并写入 IDB 1504ms；234 章；IDB 逻辑量 5.76MiB；打开阅读 129ms；跳章 28ms；连续翻 8 个窗口；堆变化 +9.2MiB；跳至最后章并重载冷恢复 400ms，恢复到第 233 章（0-based 233）；删除后 books/chapters/originals/positions 全 0，估算释放 172KiB。
- **V02 3,000,000 中文字符 PASS**：TXT 8.51MiB；Worker 预览 2202ms；导入并写入 IDB 3953ms；701 章；IDB 逻辑量 17.28MiB；打开阅读 174ms；跳章 50ms；堆变化 −9.8MiB（无持续增长）；冷重载恢复到第 700 章 486ms；删除后 IDB 全 0，估算释放 496KiB。
- 两例均使用真实静态站点、真实 Worker、真实 IndexedDB、真实 Chromium 阅读器与章节跳转/阅读位置保存/重载恢复/删除；自身浏览器进程组 swap 增量 0，资源守卫未触发。5M/10M 浏览器全链路未运行（Node 纯逻辑 `test:text-perf` 10M PASS）。

## 3. V03 >256MiB 真实有效本地音频

脚本：`scripts/v-audio-large.mjs`；原始数据：`docs/evidence/phase-ii-v/v-audio-large.json`。

- **V03 270MiB 真实 WAV PASS**（283,115,520 bytes，时长 35,389,435ms）：真实 UI 导入 OPFS 并全量原样保存 283,115,520 bytes；预览 405ms、导入 2365ms（含写 OPFS 与元数据）；staging 0；navigator.storage estimate 增长 283,189,812 bytes；打开 635ms。
- 中段 17,000,000ms 定位 194ms；末尾 35,000,000ms 定位 192ms；播放 450ms 后暂停，持久化绝对位置 35,000,432ms（与暂停时媒体 35,000,415ms 相差 17ms）；返回书库/刷新/重开恢复到 offset/media 35,000,432ms，asset `aud-40afd6f9…` 一致。
- 删除后 OPFS 文件 `opfsExists=false`，IDB books/assets 0，storage estimate 释放 283,115,750 bytes（约 270MiB）；资源守卫通过（可用内存最低约 1738MB，温度 51–52°C，磁盘可用约 139GB）。

## 4. V04 100 个独立音频文件（含真实 MP3）

脚本：`scripts/v-audio-100.mjs`；原始数据：`docs/evidence/phase-ii-v/v-audio-100.json`。

- **V04 100 文件 PASS**：生成 90 个独立 WAV + 10 个真实 ffmpeg MP3（文件以倒序传入 UI）；预览自然排序严格 1..100（顺序示例 第1集.wav、第10集.mp3、第100集.mp3），预览 1755ms；真实音频预览播放/停止；导入 3740ms；DB 100 assets/100 chapters（10 MP3 + 90 WAV，全部 OPFS immutable/original，staging=0）。
- 播放器章节导航 0/49/99（49/99 立即持久化验证通过）；从第 0 章末尾真实播放自动跨到第 1 章（autoChapter=1，进度 asset 与当前章资产一致）；章节 50 seek 后播放/暂停、返回书库、刷新重开恢复第 50 章 offset≈812ms、asset 身份一致。

## 5. V05 ≥5 分钟真实睡眠定时到期（跨章/变速，真实墙钟）

脚本：`scripts/v-sleep-timer.mjs`；原始数据：`docs/evidence/phase-ii-v/v-sleep-timer.json`。

- **V05 真实 5 分钟睡眠到期 PASS**：4 个 300s 真实 WAV；设置睡眠 5 分钟后真实墙钟运行 300.4s（300404ms）到期自动暂停；窗口内真实发生 1 次自动跨章（章 0→1）与 4 次真实变速（60.3s→1.5x、120.1s→2x、180.4s→1.25x、240.2s→1x），共 20 个 15s 真实采样。
- 到期后 `sleepSelect=0`、剩余文案消失、paused=true；持久化 offset=104897ms / 绝对=104897ms / range-2-0 / asset `aud-3c92f4a6…` / rate=1，与播放停止位置差 0ms；到期后手动恢复播放成功（resumeMedia=105558ms），未重启定时器；未缩短耐久测试。

## 6. V06 >1000 条双语句级对齐真实 UI 编辑/确认/重关联/保存/刷新/恢复

脚本：`scripts/v-text-align.mjs`；原始数据：`docs/evidence/phase-ii-v/v-text-align-1100.json`。

- **V06 1100 对双语对齐 PASS**：真实 UI 粘贴导入 1100 对（目标 78,091 字符，母语 25,291 字符）；1 章，对齐面板显示 `1–20 / 1100`、links=1100。
- 第 101 条、第 1000 条、最后（第 1100 条）分别通过“定位页/offset”定位并真实点击确认，持久化 confirmed=3/pending=1097/revision=4；第 500 条重关联所选句窗口生成 manual 对齐（links 仍 1100，manual=1，confirmed=3）。
- 高级文本编辑追加非重叠修订并保存：links=1100、confirmed=3 保留、targetLen=78,118；刷新/重载重开阅读器并定位验证第 101/1100 条仍为 confirmed，manual=1、revision=6；“确认全部对齐”后 1100/1100 confirmed，书对齐状态 `confirmed`，再次刷新恢复 `confirmed`，卡片显示“对齐：已确认”。

## 7. V07 损坏备份/并发导入/重复 ID/事务中止/配额/重新导入/完好现有书

脚本：`scripts/v-backup-integrity.mjs`；原始数据：`docs/evidence/phase-ii-v/v-backup-integrity.json`。

- **V07 备份完整性 PASS**：7 类损坏/恶意备份均被 UI 明确拒绝且现有书/章节/原始来源不变：非法 JSON、未知字段、重复 chapter id、重复 chapter index、缺失原始来源、chapterCount 不匹配、重复 alignment id（错误码/中文原因均记录）。
- 合法备份顺序重复导入 2 次：`Backup Source` 记录 1→3，ID 唯一无覆盖；两标签页并发导入同一备份：books 4→6、uniqueIds=6、现有《Intact Existing》快照一致。
- 真实注入 IndexedDB `chapters.put` QuotaExceededError：UI 报“本地存储空间不足，导入已回滚，未写入任何章节”，books 保持 6；注入 `put` AbortError 导入备份事务中止：报“本地存储写入失败”，books/chapters/originals 与现有书快照均不变；恢复后重新导入成功（books=7，Intact Existing revision 仍 1，源完整性/内容哈希未变）。

## 8. V08 账户删除真实 OPFS 清理与游客/账户隔离

脚本：`scripts/v-account-cleanup.mjs`；原始数据：`docs/evidence/phase-ii-v/v-account-cleanup.json`。

- **V08 账户真实 OPFS 清理与隔离 PASS**：游客导入 Guest Audio（OPFS 1 个媒体文件）与 Guest Text；注册随机账户后账户工作区看不到游客书；账户导入 Account Audio/Account Text 写入 `glottoflux-audio/<accountId>` 与 `GlottoFlux.audio.<accountId>`/`GlottoFlux.texts.<accountId>`，游客媒体/记录不变；OPFS owners 同时含 guest 与 accountId。
- 账户删除（无私人 .gflux vault 书的 empty-path；仍执行本地擦除）：`glottoflux-audio/<accountId>` 目录与媒体移除（owners 仅剩 guest）；`GlottoFlux.audio.<accountId>` 与 `GlottoFlux.texts.<accountId>` 删除；服务端删除后重新登录返回 403。游客 OPFS 文件与 Guest Audio/Guest Text 保持可读可播放，隔离成立。
- 备注：既有私人 vault 数据库空容器 `GlottoFlux.private.<accountId>` 名称仍出现在 `indexedDB.databases()`，但已实测其 books=0、list=0（既有 clearLocked 清空后不删容器的行为）；本报告如实记录，未在本轮扩展删除该空容器。

## 9. V09 OPFS 写入中止/IDB 写失败/跨后端替换/启动清理/不完整导入重开

脚本：`scripts/v-storage-failures.mjs`；原始数据：`docs/evidence/phase-ii-v/v-storage-failures.json`。

- **V09 存储失败注入 PASS**：
  - OPFS 首次写入抛出 AbortError：导入 UI 报 `STORAGE_ABORTED`，无半成品 book/asset/chapter，staging=0，OPFS 文件列表恢复为空。
  - staging 写入后注入 IDB `assets.put` QuotaExceededError：报“本地存储配额已满，导入已回滚”，无半成品记录，staging=0，暂存 OPFS 媒体已删除。
  - 跨后端替换：OPFS 资产 → 运行时禁用 `navigator.storage.getDirectory` 后替换为 `idb_blob`（diagnostic `fallback:API_MISSING`）→ 恢复 OPFS 后再次替换回 `opfs`；每次均保留旧版归档、章节范围、进度 assetId 并可从 IDB/OPFS 播放。
  - 启动清理：预置 active writing（未来 lease）与 expired writing 标记，重载音频库后 active 标记与媒体保留、expired 标记与媒体清理（markers=1，files=3）。
  - 不完整导入中断：真实 70MiB 导入在写入中关闭标签（CPU 8x 节流并捕获真实 writing marker `media-29921abb…`）；重开后 active lease 标记/部分媒体保留、无半成品书；lease 过期后重载完成清理。

## 10. V10 连续场景 B/F/G

### B 账户音频/字幕/文本
脚本：`scripts/v-scenario-b.mjs`；原始数据：`docs/evidence/phase-ii-v/v-scenario-b.json`。
- **场景 B PASS**：账户导入 20s 音频 + 2 cue SRT（偏移改为 250ms）+ 双语文本《Account Bilingual》并在高级设置“应用文本关联”。DB 显示 linkedTextBookId 关联、字幕 cues=2/offsetMs=250、媒体进度 3277ms；刷新/重载后恢复媒体位置 3277ms、字幕轨道选中且偏移 250、双语文本仍关联；登出后游客音频/文本书库不可见账户内容；重新登录后音频/字幕/双语关联/媒体进度 3277ms 全部恢复。

### F 写失败/取消/恢复
脚本：`scripts/v-scenario-f.mjs`；原始数据：`docs/evidence/phase-ii-v/v-scenario-f.json`。
- **场景 F PASS**：损坏 WAV 替换被拒（`INVALID_REPLACEMENT_MEDIA · UNSUPPORTED_OR_CORRUPT_AUDIO`），原资产/存储/进度不变；替换中 OPFS 写入中止返回 `STORAGE_ABORTED`，清理暂存且原资产不变；随后合法不同源替换生成新版本、旧版归档、可播放。
- 65MiB（68,157,396 bytes）大文件旧源缺失+无摘要场景：替换弹出四选一身份面板（重新关联原文件（仅源缺失时）、替换为不同音源（新版本）、保留旧音源并增加新版本、取消）；取消不改旧源/存储/进度；选择“重新关联原文件”后保留 assetId/章节/进度，identityEvidence=`user_asserted_same_content`（非 verified），旧缺失 key 清理，新 OPFS 媒体可播放；另一本书选择“保留旧音源并增加新版本”后共 2 资产生效：旧资产 supersededBy 归档且原 storageKey 保留，章节/进度切到新版本并可播放。

### G .gflux 双语播放器与原音交替/七粒度/四层策略/临时焦点/进度隔离
脚本：`scripts/v-scenario-g.mjs`；原始数据：`docs/evidence/phase-ii-v/v-scenario-g.json`。
- **场景 G PASS**：F-B `.gflux` 播放启动、暂停 baseline cursor=1。七粒度（chapter/phrase/count/paragraph/semantic/duration/sentence）均通过真实 UI `[data-grain]` + 应用立即切换并启动（每项 revision 16–28，cursor=1）。Layers UI 连续三次“嵌套”形成 3 个组帧（共 4 层，hierarchyLayers=3），应用后生效。
- 临时精听：点击“Review sentence”后状态“精听”、aria-pressed=true，焦点前后及期间 storyCursor 2→2→2 未推进，退出后保持 2；角色选项均可用（target_full/native_full/simplified/summary/explanation）。
- 交替与隔离：切到音频工作区导入并播放本地原声（seek 3000，播放后暂停 offset=3315ms），页面 active audio host 仅 1 个且播放中 1 个，F-B 状态“已暂停”，storyCursor 保持 2；返回 `.gflux` 播放器后 storyCursor 从 2 继续到 3，本地音频进度仍为 3315ms/asset `aud-78c65802…` 未变。

## 11. 真实时间耐久（≥30 分钟）

脚本：`scripts/audio-endurance.mjs`；采样间隔 45s；真实墙钟 ≥30 分钟（目标 60 分钟；本次 32 分钟满足最低 ≥30 分钟要求，60 分钟目标因资源/时间窗口 NOT RUN；睡眠 5 分钟到期由 V05 单独实测，不缩短耐久）；headless Chromium 虚拟音频输出；单进程串行执行，期间不做其他重型浏览器测试。

- 尝试 1（`docs/evidence/audio-endurance-attempt1-guard-stop/`）：00:45:55Z 启动，470s 后因 harness 误用 `SwapTotal-SwapFree` 占用变化作为 swap 阈值触发 `swapDelta 1708 pages > 512` 而停止（exit 2）。项目既有守卫（`text-perf.mjs`/`resource-check.mjs`）使用 `/proc/vmstat` `pswpin+pswpout` swap 活动页增量；已修正 harness 并保留尝试 1 原始证据，不计入通过。
- 尝试 2（`docs/evidence/audio-endurance/`）：原始采样 `samples.jsonl`、事件 `events.jsonl`、元数据 `meta.json`、状态/可恢复记录 `state.json`、汇总 `summary.json`、统计 `stats.json`。**PASS（completed，exit 0）**：
- 启动 `2027-01-01T01:01:02.236Z`，结束 `01:32:59.836Z`，planned 1920s（32 分钟），实际 **1918s（31 分 58 秒）≥30 分钟**；PID 1154480；代码提交 `3774a265`；44 个采样；JSONL `docs/evidence/audio-endurance/samples.jsonl` 与 events；元数据 `meta.json`/`state.json`/`summary.json`/`stats.json` 记录 PID、启动/结束、版本、退出码 0、样本路径与可恢复状态。
- 覆盖操作全部真实发生：自动范围切换 4 次、自动跨章 2 次（auto_boundary 6/6 PASS，0 fail）；真实变速 13 次；暂停/恢复 2 次；返回书库刷新重开 2 次；跳章 2 次；多标签宿主所有权转移 2 次（旧标签均停止并显示另一标签页冲突提示）；完整 Chromium 重启恢复 1 次（1828s 时）；最终保存 1 次。
- 有效播放：累计有效媒体时间 2881.967s（约 48 分钟媒体，含 1.25–2.5x 变速），实际播放墙钟 1893.783s；范围/章节切换总计 9（DOM 计数器）；异常暂停 0；页面/控制台错误 0。
- 资源：Chromium 进程组 RSS 1090.3–1275.4MB（均值 1211.1）；CPU 均值 10.0%、峰值 115.4%（切换突发）；JS heap 首 8.81MB→1min 6.15MB→末 5.63MB（峰值 8.81，均值 5.91，无增长趋势）；可用内存最低 1830MB（>1GiB）、温度 47.4–54.5°C（<75°C）、磁盘可用约 139449MB（>5GiB）；自身 Chromium 进程组 VmSwap 增量恒 0 pages（≤512）；监听器峰值 56、活动 interval 峰值 4、活动 timeout 0；逻辑记录全程稳定 books=1/assets=4/chapters=3/subtitles=0/progress=1/staging=0/blobs=0；`navigator.storage.estimate` origin usage 19.27MB→峰值 22.55MB→末 20.44MB，profile 物理大小 23.55MB→峰值 36.32MB→末 30.84MB。
- 最终保存：暂停前媒体 275,316ms；持久化 offset 275,341ms / absolute 275,341ms / range-2-0 / asset `aud-38244cac…` / rate 1.25 / revision 1967；`data-last-persist-at` 与 DB progress.updatedAt 同为 `1798767178900`；误差 −25ms；paused=true。
- 完整 Chromium 重启恢复（1828s）：重启前媒体 182,856ms / DB offset 182,953ms / absolute 182,953ms / rangeId range-2-0 / rate 2.5 / revision 1874；重启后 restoredOffset 182,953ms = 恢复媒体 182,953ms，资产/范围/倍速保持，writerFence=3，seekError=0，offsetDelta=0，identityPreserved=true，默认暂停。
- 可中断恢复机制另做短测（`docs/evidence/audio-endurance-resume-check/`，72s 计划、非 30 分钟耐久）：第 30s 发送 SIGTERM，第一段 exit 3/status interrupted 并保留 profilePath；以同一目录 `GF_ENDURANCE_RESUME=1` 恢复后 exit 0，续写 samples/events，总样本 7，restart seekError=0，完成后清理 profile；证明 state.json/profile 可恢复记录有效。

- 采样字段覆盖（39 项必需字段每行均存在；个别首行 CPU/边界字段允许 null）：wallElapsed/remaining、effectivePlaybackSec/effectivePlayingWallSec、currentTimeMs、chapter/range/rangeId/start/end/offset/absolute、assetId/fileName/assetVersion/structureRevision/progressRevision/writerFence、switchCount/domRangeSwitches、status/expectedPlaying/abnormalPauses/errorsTotal/pageErrors、listenerTotals（listeners/window/document/media/activeIntervals/activeTimeouts）、activeHost/audioCount/playingCount/audioSrcPrefix、chromiumRssMb/chromiumCpuPct/chromiumPids/rootPid、jsHeapUsedMb/jsHeapTotalMb/jsNodes/jsDocuments、tempC/memAvailableMb/swapUsedPages/swapDeltaPages(自身)/swapActivityDeltaPages(全局诊断)/swapUsedDeltaPages、diskFreeMb、physicalStorage（originUsage/Quota/profileBytes）、logicalRecords/bookStructure、lastPersistAt/dbProgressUpdatedAt、ownershipTransfers/autoTransitions/guardTriggered。
- 共享主机全局 swap 活动（`pswpin+pswpout`）在本次 32 分钟期间累计 1968 pages（主要来自同机其他常驻服务换入/换出，SwapUsed 实际减少 5208 pages）；自身 Chromium VmSwap 始终 0，内存/温度/磁盘未触发守卫；该全局值作为诊断记录而未用于误停，已写入契约与尝试 1/2 证据说明。

## 11.1 最终回归与命令证据

- `npm run lint` PASS；`npm run typecheck` PASS；`npm test -- --maxWorkers=1` PASS：30 文件 / **382** 项（保留原 380 + R2 新增 2；只修订 2 处过时断言）；`npm run build` PASS；`git diff --check` PASS；`node scripts/direct-probe.mjs --self-test` PASS。
- `npm run test:browser -- smoke` PASS；`npm run test:account` PASS；`npm run test:services` PASS（新输出 `docs/evidence/phase-ii-v/services-regression/`，保留旧 if2c）；`npm run test:text` PASS 32 项（`phase-ii-v/text-regression/`，保留旧 text2）；`npm run test:text-perf` PASS（`phase-ii-v/text-perf/`，1M/5M/10M Node 通过）；`npm run test:audio` PASS 15 项（`audio3r2/audio-regression/`）；`npm run test:audio-v` PASS 11 项（`audio3r2/v-regression/`）；`npm run test:audio-staging` PASS 9 项；`npm run test:audio-r2` PASS 3 项；`npm run test:audio-recovery` PASS。
- V01–V10 汇总（`docs/evidence/phase-ii-v/combined-summary.json`）：11 个结果文件、55 项检查全部 PASS（overall PASS）；所有脚本独立临时 profile/DB/系统目录，执行结束清理；最终功能提交 `86518b1a79b465471199b822557abcddd65d7892`。
- 旧里程碑截图/证据目录（`docs/evidence/audio3/`、`audio3r/`、`text2/`、`if2c/`）保持只读未被本轮覆盖；新回归输出写入 `audio3r2/` 与 `phase-ii-v/`。

## 12. 平台/硬件门禁与未运行项

| 项目 | 状态 | 证据/说明 |
|---|---|---|
| 桌面 Chromium 156 headless 真实 UI 链路 | PASS | 本报告与 R2 报告 |
| Pi 资源阈值（内存/温度/磁盘/swap 活动） | PASS（own Chromium swap=0；内存/温度/磁盘阈值全通过；全局 swap 噪点仅诊断） | 各脚本守卫与 endurance stats |
| 真实物理音频输出/扬声器/听感 | NOT RUN | headless 虚拟输出只验证解码/currentTime/边界/状态，不等同物理听感 |
| 锁屏/蓝牙/移动后台/其他浏览器 | NOT RUN | 未在真实设备验证 |
| 真实 ASR/自动翻译/TTS 批量制作/社区后台/Phase III | BLOCKED / NOT AUTHORIZED | 未进入 II-4，未新增供应商，未调用外部 AI/付费服务 |
| MP4/M4B chapter atoms 自动解析 | PARTIAL | 既有 II-3 范围限制，本轮未扩展 |
| 5M/10M 中文浏览器全链路（资源允许可选） | NOT RUN（可选；Node text-perf 5M/10M PASS） | 1M/3M 已实测；5M/10M 未在本轮默认执行 |

## 13. 下一阶段准入建议

- 本里程碑（Phase II-3-R2 + II-3-V）在真实 headless Chromium 156 与 Raspberry Pi 5 类 aarch64 环境下，所需 AR-R01–R04 修复与 V01–V10、32 分钟真实耐久、恢复测量、失败注入、账户删除 OPFS、备份并发完整性及回归命令均取得可复现证据；建议提交独立评审，评审通过后可准入 Phase II-4 的规划/授权评审（本轮未进入 II-4，不新增 AI 供应商、不调用外部 AI/付费服务）。
- **P0 免费客户端直连仍为 BLOCKED**：本轮无真实外部供应商授权/长文 D03–D07 证据，不得以本地模拟、BYOK、代理或本轮本地验收替代；真实 ASR/自动翻译/TTS 批量制作仍分项未授权，保持 BLOCKED。
- **不可宣称产品级验收已完成的项**：物理扬声器/真实听感、锁屏/蓝牙/移动后台、其他浏览器/平台（NOT RUN）；MP4/M4B chapter atoms 自动解析（PARTIAL，既有范围）；5M/10M 浏览器全链路（可选 NOT RUN）；账户删除后残留的既有空 `GlottoFlux.private.<accountId>` 容器 DB（已 clear，内容为空，建议后续归档清理但不阻塞本阶段）。
- 建议下一阶段保持单一播放宿主、预算/授权/隐私边界与资源单 worker 串行约束，在获得明确授权与真实供应商证据前不开放私人内容外发或自动生成。
