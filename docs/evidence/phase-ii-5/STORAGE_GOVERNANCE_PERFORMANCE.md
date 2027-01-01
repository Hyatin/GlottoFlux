# 长篇翻译存储治理与性能对照（TR-R05 / TR-R07）

数据：`translation-perf-r5.json`（回环模拟供应商，延迟 0；模拟结果不代表真实翻译质量）与 `ui-build-perf-r5.json`。

## 1. 规范化存储与单批行为
- v2 IndexedDB stores：`taskHeaders/batches/batchItems/documents/segments/undo/glossaries/candidates/cache/meta/authorizations`；任务列表/恢复按任务头和分页摘要读取，不默认加载所有任务正文；`getTranslationTaskHeader` 提供轻量进度（batchSummary）。
- 单批提交 `commitTranslationBatchAtomic` 只读取任务头、当前批次、该批 items、文档 meta、该批 segment keys（按 key 逐个 `get`）和必要 cache；写入仅本批变更 segments、批次、任务头、文档 meta 与 scoped cache；不读取全书/全任务，不重写全任务。
- 完成任务删除重复 `batchItems`（`compactCompletedTranslationTask`/`cleanupTranslationTasks`），取消/废弃任务可清理；缓存有界 2000（超限淘汰最旧）；人工/确认/候选不受普通缓存淘汰。
- v1→v2 迁移在单事务写新表后标记 `migrationV2`，旧 `tasks` 保留作为保护与重试来源。

## 2. 规模测量
### 纯逻辑规划（Node 24.24.0，单 worker）
| 片段 | 规划 ms | 批次数 | 预计字符 | 预计 tokens | RSS after MB | Heap after MB |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | 14.49 | 5 | 2,745 | 2,261 | 201.1 | 53.9 |
| 1,000 | 30.02 | 50 | 30,645 | 22,961 | 201.1 | 61.1 |
| 10,000 | 217.89 | 500 | 336,331 | 238,754 | 235.6 | 69.9 |
| 100,000 | 1,854.11 | 5,000 | 3,662,912 | 2,396,685 | 401.9 | 187.9 |

### 真实 Chromium + IndexedDB 完整流程（100/1,000/10,000 片段）
| 片段 | 导入 ms | 首次打开 ms | 规划 ms | 运行 ms | 批次 | mock 调用 | 重复调用 | 提交周期 P50/P95(ms) | 冷重开 ms | 热重开 ms | 逻辑字节 | IndexedDB 应用占用增量字节 | JS Heap after MB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 506.12 | 961.78 | 88.65 | 789.03 | 10 | 10 | 0 | 32 / 96 | 1,219.12 | 75.65 | 350,942 | 589,824 | 16.9 |
| 1,000 | 279.28 | 318.56 | 179.91 | 3,191.40 | 50 | 50 | 0 | 29 / 46 | 1,203.67 | 61.07 | 3,856,651 | 5,390,336 | 29.2 |
| 10,000 | 312.17 | 421.11 | 547.06 | 32,540.52 | 500 | 500 | 0 | 31 / 43 | 1,392.61 | 114.31 | 31,010,574 | 45,223,936 | 111.7 |

- 分类逻辑字节（10,000 片段示例）：segments 19,215,988（必要译文产物）、batchItems 7,483,239（任务进行中上下文/批次项，完成后压缩清除）、batches 2,493,638、cache 1,806,929（有界截断）、documents/taskHeaders/undo/glossary/candidate 共 10,780；无整本复制到第三份数据库，段记录按源片段 ID 关联，上下文包含在 batchItems 中并随完成清理。
- 实际 IndexedDB 目录增量与逻辑字节比例约 1.4–1.7（结构化克隆/索引开销）；冷重开 1,203.67–1,392.61ms（页面刷新+重新打开工作区）；热重开 61.07–114.31ms。
- 每批 IndexedDB 操作（instrumentation 统计自点击 Start 到完成，含一次性的文档初始创建、任务规划写入及验收轮询读取，因此为摊销值）：100：reads 34 / writes 51.3 / getAll 4.6；1,000：43.28 / 90.48 / 4.14；10,000：43.96 / 108.27 / 4.92；writes 增长来自初始一次写入 10k segments/items/cache 以及缓存上限 2000 后的持续淘汰 delete；单批提交代码路径读取固定为 taskHeader+batch+items+docMeta+该批 segment keys（20 段/批），不随书长增长（`getAll` 仅当前批 items 索引范围，不读全书）。
- 资源守卫（动态 `PAGESIZE=16384`，系统+进程双层，独立 worker）：0 违规；`MemAvailable` 样本 2,296.8–2,532.5MB；温度 ~50.15–52.35°C；swap 活动 0.70–5.41 pages/2s、采样期 swap 使用增量 28–68 pages；Chromium RSS 约 1,049–1,247MB；Node RSS 256.5–275.8MB；Chromium JS Heap 16.9–111.7MB；全部样本 `pageSizeBytes=16384`。
- 恢复/重复：冷/热重开恢复文档与任务；模拟调用 10/50/500 与批次数一致，重复调用 0；中断/暂停/重启恢复不重复已完成批次（`translation-accept` 与 `translation-reliability-accept`）。

## 3. 构建与 UI 计量口径（TR-R07）
- 统一字段：`rawBytes`、`rawKiB`（bytes/1024）、`rawKbDecimal`（bytes/1000，Vite 输出同口径）、`gzipBytes`、`gzipKiB`、`gzipKbDecimal`；`scripts/ui-size-perf.mjs` 输出同环境同方法（当前 dist 逐文件读取+gzipSync）及网络 CDP encodedDataLength。
- 旧报告 482.42 为 **KiB**（=493.99 kB decimal，即同一文件的不同单位），不是代码差异；修订报告同时列出两种单位，并保留旧证据不删除。
- 构建未提高 `chunkSizeWarningLimit`；通过为纯 TS workspace 包声明 `sideEffects:false` 并将生命周期清理改为动态导入，player chunk 从基线的 677.60 kB（gzip 209.92 kB）降至 **366.98 kB decimal / 358.38 KiB（gzip 112.80 kB / 110.16 KiB）**（raw -45.8%，gzip -46.3%）；初始入口 JS（index+client+player）合计 **558.33 kB decimal / 545.25 KiB（gzip 172.72 kB / 168.67 KiB）**；构建无 >500kB 警告。
- 异步分包（`ui-build-perf-r5.json`）：translation-store 92.39 KiB、audio-workspace 88.99 KiB（含 ASR 区）、services 75.36 KiB、translation-workspace 66.15 KiB、alignment-workspace 49.02 KiB、text-workspace 44.04 KiB、listening 22.44 KiB、asr-audio 14.41 KiB、alignment-store 13.28 KiB、account 12.02 KiB（均为 KiB，gzip 见 JSON）。
- 首次网络传输（gzip 静态服务+CDP encodedDataLength）：首播放器 577.4ms / 13 请求 / 总 776,506B（含开始播放的演示音频媒体；JS 188,223B、CSS 13,131B）；首 ASR 235.16ms / 3 请求 / 53,806B（JS 51,419B、CSS 2,387B）；首文本 359.11ms / 2 请求 / 17,924B（JS 15,740B、CSS 2,184B）；首翻译 417.99ms / 3 请求 / 46,488B（JS 44,649B、CSS 1,839B，含翻译 store 分块）；导航第 1 轮 2 请求 28,098B，导航第 2 轮 0 请求 0B。
- 单音频宿主/单 Controller：`controllersCreated=1`、`playerMounts=1`、`playerUnmounts=0`、`audioContextsCreated=1`、DOM audio 元素 0；导航后会话仍 playing；活跃 interval 2、active timeout 0；监听器计数为近似 add-minus-remove 值 454（未计 once 自动移除），未用作精确监听器总数。
