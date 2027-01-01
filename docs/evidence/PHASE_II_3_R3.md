# Phase II-3-R3 修复报告 · 残余进度与资源保护纠正

- 基准：`a82b28b780746840121ee11b157c42a2dabf965c`；R3 修复在 Phase II-4 同分支提交，最终提交以 `git log`/交付说明为准。关联：[R2 契约](../PHASE_II_3_R2_CONTRACT.md)、[ADR-032](../adr/0032-asset-identity-recovery-integrity.md)、[ADR-033](../adr/0033-original-audio-asr-transcription.md)。

## R3-01 同资产重新切段媒体进度错误

基线失败回归：`tests/review-fixes-9.test.ts` 在未修改基准上 14 failed / 2 passed（原始失败日志 `docs/evidence/r3-baseline-unit-failures.txt`：Repro1 错误映射到 new0/absolute15000；Repro2 错误返回 55000；Repro3 直接返回首个重复候选且 needsReview=false；版本不一致未复核；缺少稳定 ID 结构变化未保守复核；随机分区不守恒）。

修复：
- `restoreMediaProgress(progress, chapters, {assetVersions?})` 重建恢复优先级：可信资产身份/版本 → 有效稳定 `rangeId` → 同一资产上的可信原始媒体时间 → 新结构中包含该时间的范围 → 无法唯一定位或间隙/缺失时明确 `needsReview`/`unresolved` 并保留 `preservedAbsoluteMediaMs`。旧 chapter/range 索引仅作提示，不覆盖已验证原始媒体时间；范围变化后不复用旧 offset，统一换算 `offset = originalAbsolute - newRange.start`；半开区间边界归属下一个范围，终章末端映射末端 offset；旧错误倍速 `absoluteMediaMs` 由旧范围+offset 重算并标记 `legacyAbsoluteMismatch`；`assetVersion` 不一致标记 `versionMismatch` 强制复核；`assetId` 缺失的旧记录在结构变化时保守复核；重复相同范围无区分依据时 `ambiguous=true` 待复核，有效稳定 rangeId 或唯一旧边界可消歧；缺失资产不静默映射到其他资产。
- 调用方：`apps/web/src/audio-store.ts` 章节迁移事务读取 assets 版本并把 `assetVersions` 传入；`apps/web/src/audio-workspace.tsx` openBook/替换/合并传递版本映射；`restoreMediaProgress` 返回 `unresolved` 时迁移事务保留原可信进度字段并标记 `needsReview`，不写入猜测临时位置；`unresolvedProgressRef` 阻止播放/暂停/生命周期自动保存覆盖旧可信进度，只有用户显式 seek/跳转/替换/合并等操作才解除并持久化新位置。
- 单元验证：`tests/review-fixes-9.test.ts` 16 项全部通过（含 250 轮随机合法重新分段守恒测试、半开边界、终章末端、间隙、多候选、重复范围、版本不一致、旧倍速 absolute、无稳定 ID、缺失资产等）。
- 真实 Chromium 验证：`scripts/audio-r3-accept.mjs` PASS（`docs/evidence/r3/results.json`）：
  - Repro1：同一 60s 资产重切 `[0,30000)` + `[30000,60000)`，打开恢复到 range1 媒体 45000ms，播放/暂停持久化 offset≈15.2s/abs≈45.2s（非 new0 15000）。
  - Repro2：移至 `[40000,60000)`，打开媒体 45000ms，持久化 offset≈5.2s/abs≈45.2s（非 55000）。
  - Repro3：两个相同 `[30000,60000)` 范围且无稳定 rangeId 区分，UI 显示媒体进度待复核，绝对位置保持 45000ms，`needsReview=true`。
  - 间隙/缺失映射：打开显示待复核，播放/暂停不会把旧的 trusted 进度（rangeId=old、offset=15000、abs=45000）覆盖为临时 hint。

## R3-02 资源保护策略纠正

- 新增 `scripts/lib/resource-guard.mjs`：以 `getconf PAGESIZE` 读取实际页大小（本机 16384 bytes，禁止硬编码 4KiB）；双层保护：
  - **系统级**：`MemAvailable >1GiB`、`temp <75°C`、根盘可用 `>5GiB`、全局 swap 活动 `pswpin+pswpout ≤512 pages / 2s 观测窗口`（长间隔按速率归一化为 pages/2s，不把数十分钟累计直接与短时阈值比较）；记录 swap 活动与 swap 空间净变化分别字段。
  - **测试进程组**：Chromium 进程树 RSS（上限 2048MiB）、Chromium `VmSwap` 净增量（≤512 pages）、Node 驱动 RSS（≤512MiB）、子进程数（≤32）、活动媒体宿主数（≤1）；系统层始终同时评估，不能用进程指标替代。
  - 共享主机短时 swap 异常保留有界来源诊断（仅 comm/pid/rss/swap，不记录命令行参数/私人内容）与 `guard_pause`/`guard_wait` 事件；触发时停止当前重型浏览器任务、等待系统稳定（连续 3 个 2s 窗口）后恢复续跑并顺延计划结束时间，不稳定则 exit 2 停止报告；不擅自降低阈值、不终止其他进程。
- 脚本接入：`scripts/audio-endurance.mjs` 主循环每 2s 系统+进程检查；`scripts/v-text-large.mjs`/`v-audio-large.mjs`/`v-sleep-timer.mjs` 守卫改为共享双层 ResourceGuard；`scripts/text-perf.mjs` 与 `scripts/resource-check.mjs` 改用动态页大小并分列 swap 活动/占用净变化；`scripts/endurance-stats.mjs` 增加系统/进程指标、页大小、guard 事件统计。
- 回归：`scripts/resource-guard-regression.mjs` PASS（`docs/evidence/r3/resource-guard-regression.json`）：页大小 16384、阈值未变、长间隔 2400 pages/600s 归一化为 8 pages/2s 不触发、短窗 600 pages/2s 触发、swap 活动与占用净变化分列、进程层四项及系统层同时存在、来源诊断仅安全字段、缺失进程根安全。
- 最终代码版本 32 分钟真实耐久复验（均保留原始证据，不覆盖上一轮 R2 成功证据 `docs/evidence/audio-endurance/`）：
  - 尝试 1（`docs/evidence/audio-endurance-r3-attempt1-guard-stop/`）：最终代码 `ea25f86` 启动 8s 后因共享主机短窗 swap 活动 1914 pages/6.9s（归一化 553.9 pages/2s >512）触发系统守卫；发现 `sample()` 直接置 `guardTriggered` 绕过了暂停/等待稳定/恢复路径，改为由主循环统一处理（`fdf3e6a`），该次尝试不计入通过。
  - 尝试 2（`docs/evidence/audio-endurance-r3-attempt2-interrupted-for-ui/`）：`fdf3e6a` 运行 79s 时主动 SIGTERM 暂停，用于补齐转写工作区必需的文本点击播放/暂停/重复当前句/上一句/下一句控制与同范围停止后重播修复（`06d1fdc`）；该次尝试不计入通过。
  - 尝试 3 / 最终代码（提交 `06d1fdc`，证据 `docs/evidence/audio-endurance-r3-attempt3-guard-stopped/`，含 `stats.json`）：**BLOCKED（共享主机资源条件不允许完成 30 分钟，保留 204s 受守卫保护的真实部分证据）**。启动后 8s 因系统短窗 swap 活动触发 `guard_pause`，等待 6,007ms 连续稳定窗口后 `guard_resume`；18s 再次触发 `guard_pause` 并进入 `guard_wait`，等待 180,339ms 后系统仍不稳定（`waitStable=false`）按设计 `guard_stopped`，exit 2，共 3 个采样、实际 204s。等待末尾诊断（仅安全字段 comm/pid/rss/swap）显示他项目构建进程 PID 1609177 `node /opt/mainweb/cookwhat...` 常驻 RSS≈2.9GB/swap≈1.37GB，主机 `MemAvailable` 降至 655MB、全局 swap 活动 4,709 pages/2s，直接触发系统层内存/交换阈值；守卫未降低任何阈值、未终止他进程，按授权如实停止并继续低负载文档/提交工作，未计为 30 分钟 PASS。上一轮 R2 在提交 `3774a265` 上完成的 32 分钟真实耐久成功证据（`docs/evidence/audio-endurance/`，含 `stats.json`）保持原样未覆盖；本轮纠正守卫已通过 8 项回归与本次真实 pause/wait/resume/pause-stop 证据验证。

## 回归验证

- 最终代码提交 `06d1fdcdd4217c6c8e4cc3b023eab745479142b3`：`npm run lint` PASS、`npm run typecheck` PASS、`npm run build` PASS、`npm test -- --maxWorkers=1` PASS **33 文件 / 414 项**（保留原 382 项并新增 R3/II-4 测试）、`tests/review-fixes-9.test.ts` 16 项 PASS（基线 14 failed / 2 passed 已保存 `docs/evidence/r3-baseline-unit-failures.txt`）、`test:audio-r3` PASS 4 项、`test:resource-guard` PASS 8 项、`test:asr` PASS 18 项、`test:audio-recovery` PASS。
- 同一功能代码 `ea25f86`/`fdf3e6a` 上串行通过：`direct-probe --self-test`、`test:browser -- smoke`、`test:account`、`test:services`（16 图；首跑在服务导航期间播放恰逢步骤间隙返回 gap，未放宽断言重跑通过）、`test:text`（32 项/11 图）、`test:audio`（15 项/9 图）、`test:audio-v`（11 项）、`test:audio-staging`、`test:audio-r2`、`test:audio-recovery`、`test:text-perf`、`test:asr-probe`、`test:asr-perf`；输出重定向至 `docs/evidence/r3/regression/`，未覆盖历史里程碑证据。`git diff --check` PASS。
- V01–V10 重型真实场景本轮未重跑，按授权复用上一轮证据（原提交 `86518b1a79b465471199b822557abcddd65d7892`，55 项 PASS，`docs/evidence/PHASE_II_3_V_FINAL.md`）；其中三个脚本仅接入共享 ResourceGuard（`test:resource-guard` 覆盖守卫逻辑），不宣称在最终提交下重跑。
- 最终代码下 ≥30 分钟真实音频耐久复验因共享主机资源被其他项目构建占用而 **BLOCKED**（见 R3-02 尝试 3，204s 受守卫保护部分证据）；未降低阈值、未终止其他进程、未反复重启已成功的重型任务，上一轮 32 分钟成功证据保持原样。

## 已知限制

- 共享主机上其他项目短时高频 build/服务会暂时压低 MemAvailable 或抬升全局 swap 活动；守卫按既有阈值停止/等待重试，不通过放宽阈值规避，报告如实记录环境观测。
- 65MiB 以上压缩文件或长压缩音频直接有界解码拒绝（提示使用 WAV 原声或更短范围）；WAV PCM 范围切片覆盖长文件目标路径。
