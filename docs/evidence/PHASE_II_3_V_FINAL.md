# Phase II-3-V 真实场景综合验收报告（含 R2 复验）

- 状态：进行中（最终结果在全部验收完成后更新）。
- 基准：`59152b58a6ed7630e75c7d9eeae5b4a333f5da2a`；R2 修复稳定提交 `00306848`；契约 [PHASE_II_3_R2_CONTRACT](../PHASE_II_3_R2_CONTRACT.md)、ADR-032；R2 短测报告 [PHASE_II_3_R2](PHASE_II_3_R2.md)。
- 环境：Linux 6.18.65+rpi-2712 (aarch64)，4 vCPU，Raspberry Pi 5 类环境，Node 24.24.0，Playwright Chromium 156.0.8078.159 `/usr/bin/chromium` headless 虚拟音频输出，ffmpeg `/usr/bin/ffmpeg`；仅本地服务/临时 profile/临时账户，无外部 AI/付费服务，无生产/相邻仓库修改。
- 统一约束：重型浏览器验收单 worker 串行执行；每脚本独立临时 profile/DB/账户/目录并清理；不记录真实凭据，不上传私人内容；资源阈值 `MemAvailable > 1GiB`、`temp < 75°C`、根盘可用 `> 5GiB`、swap 活动页增量（`/proc/vmstat pswpin+pswpout`）`≤ 512 pages`，触发即停止并报告；不伪造 PASS，未运行标记 NOT RUN。

## 1. AR-R04 真实浏览器恢复误差报告

脚本：`scripts/audio-recovery-accept.mjs`；原始数据：`docs/evidence/audio3v/recovery-metrics.json`；定义见契约 §4（暂停前媒体 currentTime、暂停后持久化 DB 偏移、关标签/重开 DB、重开 loadedmetadata/seeked 媒体位置、首次恢复播放位置、稳定播放位置、assetId/rangeId；暂停持久化/DB 重开/seek/续播误差分列）。

__AR_R04_TABLE__

## 2. V01/V02 百万/三百万中文字符真实浏览器全链路

脚本：`scripts/v-text-large.mjs`；原始数据：`docs/evidence/phase-ii-v/v-text-large.json`。

__V_TEXT_LARGE__

## 3. V03 >256MiB 真实有效本地音频

脚本：`scripts/v-audio-large.mjs`；原始数据：`docs/evidence/phase-ii-v/v-audio-large.json`。

__V_AUDIO_LARGE__

## 4. V04 100 个独立音频文件（含真实 MP3）

脚本：`scripts/v-audio-100.mjs`；原始数据：`docs/evidence/phase-ii-v/v-audio-100.json`。

__V_AUDIO_100__

## 5. V05 ≥5 分钟真实睡眠定时到期（跨章/变速，真实墙钟）

脚本：`scripts/v-sleep-timer.mjs`；原始数据：`docs/evidence/phase-ii-v/v-sleep-timer.json`。

__V_SLEEP_TIMER__

## 6. V06 >1000 条双语句级对齐真实 UI 编辑/确认/重关联/保存/刷新/恢复

脚本：`scripts/v-text-align.mjs`；原始数据：`docs/evidence/phase-ii-v/v-text-align-1100.json`。

__V_TEXT_ALIGN__

## 7. V07 损坏备份/并发导入/重复 ID/事务中止/配额/重新导入/完好现有书

脚本：`scripts/v-backup-integrity.mjs`；原始数据：`docs/evidence/phase-ii-v/v-backup-integrity.json`。

__V_BACKUP__

## 8. V08 账户删除真实 OPFS 清理与游客/账户隔离

脚本：`scripts/v-account-cleanup.mjs`；原始数据：`docs/evidence/phase-ii-v/v-account-cleanup.json`。

__V_ACCOUNT__

## 9. V09 OPFS 写入中止/IDB 写失败/跨后端替换/启动清理/不完整导入重开

脚本：`scripts/v-storage-failures.mjs`；原始数据：`docs/evidence/phase-ii-v/v-storage-failures.json`。

__V_STORAGE__

## 10. V10 连续场景 B/F/G

### B 账户音频/字幕/文本
脚本：`scripts/v-scenario-b.mjs`；原始数据：`docs/evidence/phase-ii-v/v-scenario-b.json`。
__V_SCENARIO_B__

### F 写失败/取消/恢复
脚本：`scripts/v-scenario-f.mjs`；原始数据：`docs/evidence/phase-ii-v/v-scenario-f.json`。
__V_SCENARIO_F__

### G .gflux 双语播放器与原音交替/七粒度/四层策略/临时焦点/进度隔离
脚本：`scripts/v-scenario-g.mjs`；原始数据：`docs/evidence/phase-ii-v/v-scenario-g.json`。
__V_SCENARIO_G__

## 11. 真实时间耐久（≥30 分钟）

脚本：`scripts/audio-endurance.mjs`；采样间隔 45s；真实墙钟 ≥30 分钟（目标 35 分钟；睡眠 5 分钟到期由 V05 单独实测，不缩短耐久）；headless Chromium 虚拟音频输出；单进程串行执行，期间不做其他重型浏览器测试。

- 尝试 1（`docs/evidence/audio-endurance-attempt1-guard-stop/`）：00:45:55Z 启动，470s 后因 harness 误用 `SwapTotal-SwapFree` 占用变化作为 swap 阈值触发 `swapDelta 1708 pages > 512` 而停止（exit 2）。项目既有守卫（`text-perf.mjs`/`resource-check.mjs`）使用 `/proc/vmstat` `pswpin+pswpout` swap 活动页增量；已修正 harness 并保留尝试 1 原始证据，不计入通过。
- 尝试 2（`docs/evidence/audio-endurance/`）：原始采样 `samples.jsonl`、事件 `events.jsonl`、元数据 `meta.json`、状态/可恢复记录 `state.json`、汇总 `summary.json`、统计 `stats.json`。__ENDURANCE_RESULT__

__ENDURANCE_DETAILS__

## 12. 平台/硬件门禁与未运行项

| 项目 | 状态 | 证据/说明 |
|---|---|---|
| 桌面 Chromium 156 headless 真实 UI 链路 | __GATE_DESKTOP__ | 本报告与 R2 报告 |
| Pi 资源阈值（内存/温度/磁盘/swap 活动） | __GATE_RESOURCE__ | 各脚本守卫与 endurance stats |
| 真实物理音频输出/扬声器/听感 | NOT RUN | headless 虚拟输出只验证解码/currentTime/边界/状态，不等同物理听感 |
| 锁屏/蓝牙/移动后台/其他浏览器 | NOT RUN | 未在真实设备验证 |
| 真实 ASR/自动翻译/TTS 批量制作/社区后台/Phase III | BLOCKED / NOT AUTHORIZED | 未进入 II-4，未新增供应商，未调用外部 AI/付费服务 |
| MP4/M4B chapter atoms 自动解析 | PARTIAL | 既有 II-3 范围限制，本轮未扩展 |
| 5M/10M 中文浏览器全链路（资源允许可选） | __GATE_5M__ | 1M/3M 已实测；5M/10M 未在本轮默认执行 |

## 13. 下一阶段准入建议

__ADMISSION__
