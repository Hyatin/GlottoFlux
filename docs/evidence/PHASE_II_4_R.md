# Phase II-4-R 独立架构评审修复报告 + Phase II-4B 基础交付

- 基准：`bcddba9ae981fb62a32f1159a4c6c6a0c2c81126`（分支 `phase-ii/content-and-direct-services`；开始前本地/远端一致、工作树干净）。
- 本轮代码提交：`44b21e2`（R08 守卫）、`90ba655`（R01–R07 修复）、`0bb27b2`（II-4B 有界提取/原文辅助对齐）；最终证据提交见 `git log` 与交付说明。
- 授权边界：未进入完整自动翻译、批量 TTS、社区后台、Phase III 或公网部署；未调用真实收费供应商、未读取真实用户密钥；未新增/下载 ASR 模型；未修改其他仓库/系统配置/生产服务；资源阈值未降低。

## 1. 状态总览

| 项目 | 状态 | 主要证据 |
|---|---|---|
| ASR-R08 资源守卫错误 PASS 修正 + 全脚本审计 | **PASS**（资源稳定后重跑 asr-task-perf PASS；模拟违规测试 PASS） | `docs/evidence/PHASE_II_4_R_GUARD.md`、`phase-ii-4r/guard-final-violation-regression.json`、`task-perf.json`（原始错误 PASS 保留 `task-perf-wrong-pass-original.json`；守卫中止运行保留 `task-perf-guard-stopped-run1.json`） |
| ASR-R01 转写章节/逻辑顺序 | **PASS** | `tests/review-fixes-10.test.ts` 确定性随机排列测试；真实 Chromium 12 随机资产 ID 验证（`r-fixes-ui-results.json`） |
| ASR-R02 合法重复对白被删除 | **PASS** | 同窗重复 9 类用例、跨窗音频/时间/正文证据去重与不确定复核标记测试；`tests/review-fixes-10.test.ts` |
| ASR-R03 局部重新识别范围守恒 | **PASS** | 随机对齐范围 60 轮守恒测试、部分重叠阻塞/候选越界/多锚点跨资产保护；真实 Chromium 手工选范围 `[3000,4500]` 阻塞并保留旧片段、`[0,5000]` 扩范围确认应用（`r-fixes-ui-results.json`、`desktop-r03-partial-blocked.jpg`） |
| ASR-R04 主动重新识别缓存复用 | **PASS** | 强制/比较意图纯逻辑测试；真实 Chromium 隔离本地模拟供应商调用计数 15→17→18（同范围/模型/服务强制新调用）；旧候选丢弃/应用保留旧版本（`r-fixes-ui-results.json`） |
| ASR-R05 / II-4B.0 大型压缩音频提取架构 | **PASS**（+ 已知限制） | `docs/PHASE_II_4B_EXTRACTION.md`、`phase-ii-4r/extraction-results.json`、`tests/asr-mp3.test.ts`、ADR-034 |
| II-4B.1 MP3 有界提取最小闭环 | **PASS** | 真实 Chromium 14 项：3min/>15min/30min/60min >16MiB 中段/尾部 30s 对照 ffmpeg 参考（lag=0，corr 0.93–0.98）、VBR、100 窗口单次索引扫描、取消/恢复、损坏、替换失效 |
| ASR-R06 任务与转写事务一致性 | **PASS** | `docs/PHASE_II_4_R_TRANSACTION_CONTRACT.md`、`phase-ii-4r/store-consistency-results.json` 13 项：原子提交、Quota/Abort 注入回滚、恢复重建、两标签页并发、迟到/过期、取消竞争、人工编辑保护、CAS、账户隔离/删除、刷新/完整重启、v1 迁移 |
| ASR-R07 长篇转写存储与性能 | **PASS** | `store-consistency-results.json`：100/1000 窗口真实 IndexedDB P50/P95、累计写入量、逻辑/物理量、冷/热恢复、compact undo 20 条 20.6KB、自动追加 0 撤销；`tests/asr.test.ts` + `review-fixes-10` 撤销分离测试 |
| II-4B.2 已有原文辅助对齐 | **PASS（基础词汇候选闭环）**；神经强制对齐模型 **NOT BUILT（本轮不要求）** | `docs/evidence/PHASE_II_4B_ALIGNMENT.md`、`phase-ii-4r/alignment-assist-results.json`、`tests/alignment-assist.test.ts` 11 项 |
| 真实本地识别质量报告 | **PASS（合成语料实测）**；真人朗读 **NOT RUN** | `docs/evidence/PHASE_II_4B_QUALITY.md`、`phase-ii-4r/quality-probe.json`（11 样本） |
| 真实外部供应商 ASR | **BLOCKED / NOT RUN（外发权限为零）** | 未连接真实外部供应商；仅隔离本地模拟协议 |
| 最终代码保护 ≥30 分钟真实音频耐久 | **PASS（完整完成，受守卫保护）** | `docs/evidence/audio-endurance-r4/`（samples/events/state/summary/stats.json）；上一轮 204s 中止证据保留于 `audio-endurance-r3-attempt3-guard-stopped/` |
| V01–V10 历史重型场景 | **本轮 NOT RUN（按授权复用历史证据，不宣称重跑）** | 原证据 `docs/evidence/PHASE_II_3_V_FINAL.md`、`docs/evidence/phase-ii-v/combined-summary.json`（提交 `86518b1a…`，55 项 PASS）；本轮相关回归见 §7 |
| 浏览器原生真实 ASR 执行 / 平台托管后台 | **NOT BUILT**（探测降级/兼容占位不变） | II-4 既有 CAPABILITY_MATRIX |

### 1.1 最终代码保护 ≥30 分钟真实音频耐久复验

最终代码提交 `0bb27b20b304b227ee521d649e56d66bf602bf48` 上单次 32 分钟计划受保护真实音频耐久 **PASS（completed, exit 0）**，原始证据 `docs/evidence/audio-endurance-r4/`（`samples.jsonl`、`events.jsonl`、`state.json`、`meta.json`、`summary.json`、`stats.json`）；上一轮 204s 资源保护中止证据保留于 `docs/evidence/audio-endurance-r3-attempt3-guard-stopped/`，不覆盖、不计入通过。

- 实际墙钟：planned 1920s（32 分钟），actual **1930s（32 分 10 秒）≥30 分钟**，45 个采样；进程 PID 1689852；版本提交 `0bb27b2`。
- 双层守卫真实运行：期间共享主机短时 swap 突发两次触发系统层 `guard_pause`（8s 时 808 pages/2s；约 19min 时再次），每次等待 6,006/6,007ms 连续 3 个稳定窗口后 `guard_resume`，`resumeCount=2`，共顺延计划结束时间；`guardTriggered=null`，最终 exit 0。未降低阈值、未终止其他进程；守卫诊断仅安全字段（comm/pid/rss/swap）。
- 资源：`getconf PAGESIZE=16384`；`MemAvailable` 最低 2328.5MB（>1GiB）；温度 46.9–55.6°C（<75°C）；根盘可用最低 139,055MB（>5GiB）；被测 Chromium 进程组 RSS 1079.5–1224.5MB（均值 1155.8MB）、CPU 均值 5.9%（峰值 8.0%）、`VmSwap` 峰值 0 pages；Node 驱动 RSS 120.3–176.2MB；JS heap 首 9.56MB→末 5.69MB（Δ−3.87MB，无增长趋势）；全局 swap 活动最大 32 pages/2s 观测值（含守卫暂停期间稳定检查）。采样字段覆盖全部 48 项非空。
- 真实操作：自动范围切换 4 次 + 自动跨章 2 次（auto_boundary 6/6 PASS，0 失败）、真实变速 13 次、暂停/恢复 2 次、返回书库刷新重开 2 次、多标签宿主所有权转移 2 次（旧标签均显示冲突提示）、完整 Chromium 重启恢复 1 次（1828s 时：重启前 DB offset 182,110ms = 恢复媒体 182,110ms，asset/rangeId/rate 2.5/identityPreserved，seekError=0，默认 paused）；异常暂停 0、页面/控制台错误 0。
- 最终保存：暂停前媒体 289,461ms；持久化 offset 289,487ms / absolute 289,487ms / range-2-0 / asset `aud-2ef27403…` / rate 1.25 / revision 1993；mediaErrorMs −26ms；paused=true；`updatedAt=1798818311571`。
- 有效播放：累计有效媒体时间 2868.055s（约 47.8 分钟媒体，含变速）、有效播放墙钟 1888.588s；范围/章节切换计数 9。

## 2. ASR-R08 资源守卫误判修正（摘要）

完整记录见 `docs/evidence/PHASE_II_4_R_GUARD.md`。

- 原始错误证据保留：`task-perf-wrong-pass-original.json` 记录 `MemAvailable=870.9MB`、`swapActivityPagesPer2s=3721.84` 却 `status=PASS` 的原始文件。
- 修订：功能结果 `functionalResults` 与资源结果 `resourceGuard` 分列；`evaluatePerfGuard` 在任意阶段（含最终）违规即 `status='guard_stopped'`、非零退出码 2；全阶段检查（开始/规模前后/每 100 窗口/结束）；Worker Thread 独立守卫（SharedArrayBuffer 状态）覆盖同步 CPU 阻塞；模拟仅最终检查违规测试 PASS。
- 全脚本审计修复：`asr-real-probe` 运行中与最终违规中止；`text-perf` BLOCKED 非零退出码；`v-text-large/v-audio-large/v-sleep-timer` 最终守卫 + `guard_stopped` exit 2；`resource-check` 改用共享双层系统守卫；新增 `asr-extract-accept/asr-store-accept/asr-accept/asr-r-accept/asr-quality-probe` 均接入守卫与最终检查。
- 资源稳定后重跑 `scripts/asr-task-perf.mjs` **PASS exit 0**：100 窗口 create 3.36ms/queue 3.85ms/RSS 111.6MB/heap 14.6MB；1000：14.29ms/105.18ms/117.1MB/15.9MB；10000：146.21ms/11,570.61ms/188.3MB/48.2MB；25 次资源检查 0 违规。首次重跑在 10k 阶段捕获宿主短时 swap 突发（958 pages/1081ms）正确 `guard_stopped` exit 2，证据保留不计入 PASS。页大小动态读取 `getconf PAGESIZE=16384`。

## 3. ASR-R01 书籍逻辑顺序

- 稳定逻辑身份：`AsrChunk` 携带 `bookId, structureRevision, chapterId, chapterOrder, rangeId, rangeOccurrence, chunkOrder`；`MergedAsrSegment`/`TranscriptSegment`/`AsrMediaAnchor` 携带对应的 `segmentOrder` 与逻辑字段。规划按章节 `index`（逻辑顺序）排序并给全书每个范围出现分配唯一 `rangeOccurrence`，**不再因相同音源/时间/指纹消除不同出现位置**；任务创建传递 `bookId/structureRevision/intent/operationId`。
- 合并/重识别/多锚点排序使用逻辑位置比较器（`compareAsrChunksForReading` / `compareAsrLogicalOrder` / `compareAnchorForReading`），`assetId` 不再是阅读顺序依据；`mergeIntervals` 保持区间运算排序并明确区分。
- 范围匹配新增逻辑范围字段（`chapterOrder/rangeOccurrence/rangeId/chapterId`）：同音源相同时间在不同章节出现不会被局部重识别误替换。
- 证据：未修改基准上 `tests/review-fixes-10.test.ts` 9 项全失败并保存 `baseline-review-fixes-10-failures.txt`；修复后该文件 22 项通过（含 40 轮随机章节/资产 ID 乱序完成顺序守恒、重复音源 3 次引用、章节重排、apply 重识别顺序）；真实 Chromium 导入 12 个 WAV（12 个随机 UUID 资产，字典序与章节序不同），整本书任务转写文本严格为 `第1章正文…第12章正文`（`r-fixes-ui-results.json`）。

## 4. ASR-R02 合法重复对白

- 同一识别窗口内所有独立片段（即使文本相同、间隔落在旧 `max(overlap,750ms)` 内）默认保留。
- 不同窗口仅在：同一 asset+assetVersion、同一逻辑范围出现（book/structure/chapter/rangeOccurrence/rangeId）、不同窗口且窗口媒体范围真实重叠、原始片段时间段一致（≤150ms 容差）、规范化正文一致时合并边界重复；依据不足或时间不吻合时保留双方并标记 `needsReview/needs_review`。不同章节/相邻章节相同结尾开头/不同逻辑出现位置/不同资产同时间戳绝不合并。
- 证据：`tests/review-fixes-10.test.ts` 覆盖 `好，好；不，不，不；等等，等等；Yes. Yes.；No. No. No.；相同姓名；重复章节标题；重复对白；不同说话人相同内容；连续章节相同结尾开头；真正窗口重叠重复（合并起止 28,000–30,500ms）;不确定重复保留+待复核；复用结果保留两个逻辑位置；原始 ASR 结果 JSON 不变`。

## 5. ASR-R03 局部重新识别范围守恒

- `applyReRecognizedTranscript`：候选所有锚点必须完全落在选定 `scope`（资产/版本/逻辑范围/时间），否则 `CANDIDATE_OUT_OF_SCOPE`；仅删除完全位于范围内的未受保护片段；人工确认/人工修订/原始字幕/多锚点跨范围/跨资产片段一律保留。
- 未受保护旧片段与范围部分重叠时（无可靠时间/文本切分映射），返回 `SCOPE_PARTIAL_OVERLAP_CONFIRM_REQUIRED`（detail 带 `segmentIds` 与 `suggestedRange`），**不修改文档**；UI 显示候选对比计数、错误提示与建议扩大范围 `(0–5000ms)`。候选片段自身越界同样拒绝。
- `verifyTranscriptScopeConservation(before,after,scope)` 在每次应用后校验受保护/范围外片段逐一不变、新增片段均在范围内；随机 60 轮对齐范围替换守恒测试通过。
- 真实 Chromium：首次 10s 识别两段 `[0,5000)`/`[5000,10000)`；手工选 `[3000,4500)` 重新识别后应用被阻止、旧两段保持、UI 错误含 `(0–5000ms)`；改选 `[0,5000)` 重新识别应用后首段替换为候选、第二段及 `originalSegments` 原识别结果保持（`r-fixes-ui-results.json`、`desktop-r03-partial-blocked.jpg`）。

## 6. ASR-R04 主动重新识别与缓存

- 正式意图：`resume | missing_only | retry_failed | reuse_existing | force_rerecognize | compare_candidate`；`createAsrTask` 对 `purpose='rerecognize'` 强制归入 `force_rerecognize/compare_candidate`，规划器跳过 `priorChunks` 复用，生成新 `operationId`；正常 `reuse_existing`/恢复/继续仍复用已完成窗口且不重复调用。
- UI 重新识别前显示 `ASR re-recognition intent notice`：实际选中范围、强制不复用旧结果、旧内容段数、预计窗口/费用、受保护片段数；候选面板显示保留/可替换/部分重叠/越界计数，默认仅比较不替换，支持“保留原有转写”丢弃候选与应用候选（只替换范围内未确认片段，保留已确认/人工/原始字幕与原识别快照）。
- 真实 Chromium + 隔离本地模拟供应商计数：相同 12s 音源/语言/zh-Hans/服务/tiny/范围 `[0,12000]` 首次识别 1 次调用，随后两次显式重新识别分别新增 1 次调用（15→17→18；期间其他样本亦计数），候选与最终文本来自新调用；丢弃候选不改正文，应用候选后旧原文保留于 `originalSegments`（`r-fixes-ui-results.json`）。

## 7. ASR-R06/R07 事务一致性、存储与性能

契约见 `docs/PHASE_II_4_R_TRANSACTION_CONTRACT.md`。浏览器验收 `store-consistency-results.json` PASS 13 项：

- 原子完成（窗口结果+任务状态+转写同事务）；QuotaExceededError/AbortError 注入回滚（窗口保持 processing、任务不完成、转写不落库），恢复后重试成功。
- 缺失转写从本地已保存 done 窗口结果确定性重建（repaired 2，二次 0，无模型调用）；旧 v1 数据迁移不丢失任务/校订/原稿/撤销。
- 并发：真实两标签页同时 claim 同一窗口仅一方成功（另一方 `CHUNK_NOT_PENDING`）；过期/重复/错误 execution 提交 `STALE_EXECUTION`；取消后迟到回调被拒且不产生转写；人工编辑后并发 ASR 追加保留受保护修订；旧修订 `saveTranscript` 冲突 `TRANSCRIPT_CONFLICT`。
- 账户 owner 分区隔离；删除账户只删除该 ASR DB，游客保留；任务/转写列表 API 不返回 chunks/正文。
- 刷新与完整 Chromium 重启恢复任务/转写/编辑/undo。

实际 IndexedDB 性能（`store-consistency-results.json`，本机 Chromium，资源守卫 3 次检查 0 违规）：

| 窗口数 | 创建+初始保存 | 更新总耗时 | 单窗口 P50/P95/max/avg | 初期/末期均值 | 更新累计写入（调用/字节） | 累计含初始写入 | 逻辑量（任务摘要/窗口/转写元/当前片段/原稿） | 物理存储估计增量 | 冷/热恢复 |
|---:|---:|---:|---|---:|---|---:|---|---:|---|
| 100 | 32.6ms | 482.7ms | 4.1 / 7.8 / 22.4 / 4.82ms | 5.21 / 4.51ms | 700 次 / 518,385 B（约5.2KB/窗口） | 574,361 B | 756B / 85,997B / 314B / 99,975B / 92,836B | 见 JSON（约 MB 级） | 冷约 228–318ms / 热约66ms |
| 1000 | 252.8ms | 5,521.3ms | 4.8 / 8.7 / 81.8 / 5.51ms | 5.12 / 6.00ms | 7,000 次 / 5,303,496 B（约5.3KB/窗口） | 5,878,579 B | 762B / 886,800B / 319B / 1,026,075B / 953,236B | 见 JSON（约 MB 级） | 冷 317.8ms(转写)/28.4ms(任务)；热 66.1ms/25.4ms；摘要列表 205ms |

- 自动识别 100/1000 窗口写入 **0** 条 undo；20 次人工编辑后 undo 20 条/20,614 B、无全量快照（对比旧方案每编辑复制整本 1000 段）。
- 浏览器内存末态：Node RSS 138.0MB、浏览器 JS heap 16.88MB/27.19MB；逻辑数据与物理存储估计均见 JSON；100/1000 窗口只用单窗口记录写入，不重写整任务/整转写。

## 8. II-4B 有界压缩音频提取（摘要）

设计见 `docs/PHASE_II_4B_EXTRACTION.md`；验收 `extraction-results.json` PASS 14 项、资源守卫 3 次检查 0 违规。

- 真实 Chromium + 原创粉噪声 MP3 夹具（本地 ffmpeg libmp3lame 生成；独立内容为生成器原创噪声，长文件为真实完整时长）：3min 2,220,974B、>15min(1000s) 6,000,500B、30min 10,860,529B、60min **21,660,490B（>16MiB）**、VBR 30s、替换短文件、损坏文件。
- 中段/尾部 30s：方法 `mp3_frame_slice`，容器时长匹配，解码字节 192–385KB（相对 21.7MB 整文件）；与独立 ffmpeg 解码 1s 采样最佳 lag=0，相关系数 0.93–0.98；耗时 67–311ms。
- VBR 非零起点 7–17s 通过（corr 0.9662, lag0）；30min 连续 100 个 2s 窗口全部成功、索引扫描 1 次、缓存命中 99、总耗时约 6.7s（约 67ms/窗口，总解码 2.40MB）；预取消/进行中取消 `CANCELLED` 后下一窗口成功；损坏 `CORRUPT_MP3`；版本替换使缓存失效（185s vs 25s，v2 二次命中）；可替换提取器注册/重置 PASS。
- 懒加载：`asr-audio` 构建为独立 chunk（约 11.64KiB / gzip 4.35KiB），仅首次执行识别时动态导入；未新增运行时依赖。

## 9. II-4B.2 原文辅助对齐与识别质量（摘要）

- 原文辅助对齐：见 `docs/evidence/PHASE_II_4B_ALIGNMENT.md`，9 夹具证据 + 11 单测 PASS；分层、可逆偏移、重复对白、人名、广告/旁白、缺失/增补、一对多/多对一、繁简独立评价、用户接受/拒绝；自动候选 never trusted/forced，不覆盖原文。
- 识别质量：见 `docs/evidence/PHASE_II_4B_QUALITY.md`，11 合成样本；英文连续小说 WER 0.0345、重复对白 0；对话 0.4706、数字 0.7143（数字过滤 0.9091）、混合专名 0.7692、多段 0.2727；中文 CER 0.5294–1.0000（繁简折叠后 0.4118–1.0000）；RTF 0.366–2.179；中文小说样本段末超界 1 段/14,365ms、多段样本 22ms；静音/低能量噪声 `noSpeech=true`；真人朗读 **NOT RUN**。Whisper Tiny 实验性质已写入 CAPABILITY_MATRIX 与 UI 提示。

## 10. 工程回归结果（最终代码提交 `0bb27b2` 树）

- `npm run lint` PASS；`npm run typecheck` PASS；`npm test -- --maxWorkers=1` PASS **36 文件 / 452 项**（原 414 + 新增 review-fixes-10 22 + MP3 5 + alignment 11）；`npm run build` PASS；`git diff --check` PASS。
- `node scripts/direct-probe.mjs --self-test` PASS；`npm run test:browser -- smoke` PASS；`npm run test:account` PASS；`npm run test:resource-guard` PASS 8 项（输出 `phase-ii-4r/regression/resource-guard/`）；`npm run test:audio-r3` PASS 4 项（`phase-ii-4r/regression/audio-r3/`）。
- `npm run test:asr` PASS 18 项（输出 `phase-ii-4r/regression/asr-accept/`，保留旧 `docs/evidence/asr/results.json` 与旧截图）；`npm run test:asr-perf` PASS（`docs/evidence/asr/task-perf.json`，25 次守卫检查 0 违规）；`npm run test:asr-extract` PASS 14 项；`npm run test:asr-store` PASS 13 项；`npm run test:asr-r` PASS 4 项；`npm run test:asr-guard` PASS 4 项；`npm run test:asr-quality` PASS 11 样本。
- `npm run test:services` PASS（16 图，`phase-ii-4r/regression/services/`）；`npm run test:text` PASS 32 项（11 图，`regression/text/`）；`npm run test:audio` PASS 15 项（9 图，`regression/audio/`）；`npm run test:audio-v` PASS 11 项（`regression/audio-v/`）；`npm run test:audio-staging` PASS（`regression/audio-staging/`）；`npm run test:audio-r2` PASS（`regression/audio-r2/`）；`npm run test:audio-recovery` PASS（`regression/audio-recovery/`）。
- 历史重型 V01–V10 本轮未重跑，按授权复用上一轮证据；本轮无修改其测试断言，仅共享守卫适配并已由守卫回归覆盖。

## 11. 实际浏览器截图与证据路径

- `docs/evidence/asr/phase-ii-4r/desktop-r01-transcript.jpg`（12 章节真实转写工作区桌面 1440×1000）
- `docs/evidence/asr/phase-ii-4r/mobile-r01-transcript.jpg`（移动 390×844 无横向溢出）
- `docs/evidence/asr/phase-ii-4r/desktop-r03-partial-blocked.jpg`（局部范围重识别被阻塞/候选对比/扩范围提示）
- `docs/evidence/asr/phase-ii-4r/regression/asr-accept/{desktop-transcript,mobile-transcript}.jpg`（真实本地 ASR 工作区）
- 数据：`r-fixes-ui-results.json`、`store-consistency-results.json`、`extraction-results.json`、`quality-probe.json`、`alignment-assist-results.json`、`guard-final-violation-regression.json`、`task-perf*.json`、`regression/*`。

## 12. 已知限制

- 共享主机存在其他项目构建/浏览器导致短时 swap 活动突发；系统层守卫按既有阈值停止并保留来源诊断，不降低阈值/不终止其他项目；资源不稳定时相关重型验收可能如实 `guard_stopped`。
- MP3 索引扫描首次需顺序读取文件帧边界一次（不整本 PCM 解码、不保留整文件缓冲），之后按 assetVersion/storageKey 命中 LRU；MP3 以外长压缩格式仍在 16MiB/15min 上限后返回 `AUDIO_DECODE_LIMIT`。
- MP3 切片对齐使用本机 Chromium 156 实测解码器延迟常数；不同浏览器解码实现可能不同。
- 原文辅助对齐仅词汇候选，不是神经强制对齐；繁→简表有限；自动候选永不自动可信；真实翻译/TTS 不实现。
- Whisper Tiny 实验性小模型中文 CER 高、RTF 较慢且可超界；真人朗读准确率 NOT RUN；无新模型下载。
- 存储 schema v2 保留原始识别快照与任务历史直到用户删除任务/账户；候选仅内存；后续可增加历史回收策略。
- R06 故障注入通过浏览器 IndexedDB 注入 Quota/Abort 验证；真实磁盘满/浏览器进程被杀仅由完整重启/恢复测试与确定性修复覆盖。

## 13. 进入 II-5 的准入建议

1. 先由独立评审确认 R01–R08 修复与 II-4B 范围；保留真实外部供应商外发权限为零，除非重新授权并单独 ADR。
2. II-5 若涉及翻译/TTS：仅消费用户确认片段或经审核可信对齐，不能直接消费 `asr_inferred` 段级时间；显式费用/预算/凭据/内容发送独立 opt-in。
3. 进一步真实模型质量/真人样本需所有者授权与模型下载总量评估（≤300MiB）；不得默认把 Whisper Tiny 作为平台算力。
4. 可继续扩展 BoundedMediaExtractor（FLAC/MP4 等）与真实 ASR 服务适配，但需许可、体积、资源与浏览器兼容证据；保持存储 v2 原子性与资源守卫约束。
5. 重型验收继续单 worker 串行、遵守共享主机资源守卫与证据保留规则。
