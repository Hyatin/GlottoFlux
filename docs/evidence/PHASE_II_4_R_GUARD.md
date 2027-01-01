# Phase II-4-R 资源守卫误判修正记录（ASR-R08）

状态：**PASS（守卫状态与脚本修订 + 模拟最终违规回归 + 资源稳定后重跑）**；原始错误 PASS 证据保留。实现：`scripts/asr-task-perf.mjs`、`scripts/lib/perf-guard.mjs`、`scripts/lib/resource-guard-worker.mjs`，并审计修订其余性能/ASR/耐久脚本。

## 1. 原始错误证据（已保留，不覆盖）

- 文件：`docs/evidence/asr/phase-ii-4r/task-perf-wrong-pass-original.json`（原 `docs/evidence/asr/task-perf.json`）。
- 原记录：`guard.memAvailableMb=870.9`、`guard.swapActivityPagesPer2s=3721.84`（system.MemAvailable 871MB ≤ 1024MB、system.swapActivity 3721.8 pages/2s > 512 pages/2s），但脚本在 `report.guard = guard.checkSystem(Date.now()); report.status='PASS';` 后未检查最终守卫违规，错误标记整体 PASS。
- 原因：仅在各规模开始处检查守卫，未检查最终检查结果；最终违规没有覆盖 PASS；同步 CPU 循环期间无独立守卫采样。

## 2. 修正

1. **功能结果与资源结果分列**：`task-perf.json` 现为 `{status, exitCode, functionalResults:{cases,allCompleted}, resourceGuard:{pageSizeBytes,limits,checks,violations,independentWorker,topProcessesAtFailure,...}}`；功能用例与资源检查独立记录。
2. **最终违规不得 PASS**：统一 `evaluatePerfGuard(checks)`：任意阶段（start/运行/规模切换/final）有违规 → `status='guard_stopped'`, `exitCode=2`，脚本 `process.exitCode=2` 非零退出；只有全部检查干净且功能完成才 `status='PASS', exitCode=0`。
3. **全阶段检查**：每个规模创建前/后、每 100 窗口运行中、每个规模完成/切换、最终阶段（`await 800ms` 确保新观测窗口）均检查；开始/结束使用系统层原始阈值（内存>1GiB、温度<75°C、磁盘>5GiB、swap 活动≤512 pages/2s）。
4. **独立守卫避免事件循环阻塞**：新增 Worker Thread `scripts/lib/resource-guard-worker.mjs`，独立采样系统资源并写入 `SharedArrayBuffer`（数值状态/违规掩码/原因），主线程同步 10k 窗口循环通过 `Atomics` 读检查点；即使主事件循环被长同步任务阻塞，worker 仍能捕获运行期违规（回归测试以同步空转 1.3s 验证）。
5. **阈值/页大小不变**：`getconf PAGESIZE` 动态读取（本机 16384 bytes）；短窗 swap 活动按实际采样间隔归一化 pages/2s；swap 活动与 swap 占用净变化分列；不降低阈值、不暂停/终止其他项目。
6. **全脚本审计修复**：
   - `scripts/asr-task-perf.mjs`：上述重构；首次重跑在 10k 阶段捕获宿主短时 swap 突发（958 pages/1081ms → 归一化 958/2s 超阈值），正确 `guard_stopped` exit 2；证据保留 `task-perf-guard-stopped-run1.json`。宿主稳定后重跑 **PASS exit 0**（100/1000/10000 窗口完成，25 次检查 0 违规）。
   - `scripts/asr-real-probe.mjs`：运行中 `sysAfter` 违规即中止；最终检查违规 → `status='guard_stopped'`, exit 2；不 PASS。
   - `scripts/text-perf.mjs`：`BLOCKED` 改为 exit 2（原代码 `if (status !== 'BLOCKED') exitCode=1` 使 BLOCKED 退出 0 的缺陷已修）；成功路径 BLOCKED 亦 exit 2。
   - `scripts/v-text-large.mjs` / `v-audio-large.mjs` / `v-sleep-timer.mjs`：增加最终守卫检查；违规错误统一 `status='guard_stopped'`, exit 2（非 FAILED/1）。
   - `scripts/resource-check.mjs`：改用共享 `ResourceGuard` 双层系统检查（原手写未归一化 swap 逻辑移除）。
   - 新增脚本 `asr-extract-accept.mjs`、`asr-store-accept.mjs`、`asr-accept.mjs`、`asr-r-accept.mjs`、`asr-quality-probe.mjs` 全部接入守卫/最终检查（独立 worker 用于同步编码/CPU 阶段），违规即 `guard_stopped` 非零退出。
   - `scripts/audio-endurance.mjs` 保持双层守卫 pause/wait-stable/resume 语义（上一轮已修）。

## 3. 验收证据

- `scripts/asr-task-perf-guard-regression.mjs` PASS（`guard-final-violation-regression.json`）：
  - 模拟仅最终检查违规（内存 870MB、swap 3721.8 pages/2s）→ `guard_stopped`, exitCode=2，不 PASS；
  - 模拟 start/before-scale/after-scale/final 四阶段违规均 `guard_stopped` exit 2；
  - 干净检查 PASS exit 0；
  - 独立 worker 在主线程同步 CPU 阻塞 1.3s 期间仍锁存模拟内存违规。
- 资源稳定后重跑 `scripts/asr-task-perf.mjs`：**PASS exit 0**（`docs/evidence/asr/task-perf.json`）：
  - 100 窗口：create 3.36ms / queue 3.85ms / RSS 111.6MB / heap 14.6MB；
  - 1000 窗口：create 14.29ms / queue 105.18ms / RSS 117.1MB / heap 15.9MB；
  - 10000 窗口：create 146.21ms / queue 11,570.61ms / RSS 188.3MB / heap 48.2MB；
  - 25 次资源检查、0 违规。
- 已知环境事实：共享主机他项目构建/浏览器（如 cookwhat/openclaw）短时高 swap 活动会触发系统守卫；脚本按设计停止并非零退出，证据如实保留，不将受保护中止标为 PASS。
