# 性能与构建体积报告（Phase II-5 §11/§12）

原始数据：`translation-perf.json`、`ui-build-perf.json`。模拟结果仅为性能/协议证据，不代表真实翻译质量。

## 纯逻辑规划（Node 24.24.0，单 worker）
| 片段数 | 规划耗时 ms | 批次数 | 预计字符 | 预计 tokens | RSS after MB | Heap after MB |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | 14.04 | 5 | 2,745 | 2,261 | 201.4 | 53.4 |
| 1,000 | 29.33 | 50 | 30,645 | 22,961 | 201.9 | 60.4 |
| 10,000 | 221.01 | 500 | 336,331 | 238,754 | 236.4 | 69.0 |
| 100,000 | 1,839.94 | 5,000 | 3,662,912 | 2,396,685 | 402.8 | 187.3 |

规划器上下文构建使用索引化 map，避免大章节 O(N²)。所有批次数受 20 段/批等策略约束，无每句单独请求。

## 真实 Chromium + IndexedDB（回环 mock，延迟 0）
| 片段数 | 导入 ms | 首次打开 ms | 规划 ms | 运行 ms | 批次 | 模拟调用 | 重复调用 | 导航存储增量 B | 逻辑字节 B | 批次提交周期 P50/P95 ms | 冷重开 ms | 热重开 ms | 完成片段 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 273.78 | 887.03 | 76.66 | 626.28 | 10 | 10 | 0 | 380,928 | 322,425 | 13 / 64 | 1203.91 | 44.71 | 100/100 |
| 1,000 | 257.04 | 292.28 | 224.02 | 4710.37 | 50 | 50 | 0 | 3,694,592 | 3,512,425 | 20 / 50 | 1239.23 | 57.05 | 1000/1000 |

- 批次提交周期为 claim(`startedAt`)→原子提交(`completedAt`)包含 mock HTTP（延迟 0）与 IndexedDB 事务；重复完成后批次不会再次请求（duplicateCalls=0）。
- 资源守卫（动态 `getconf PAGESIZE=16384`，系统+进程双层，独立 worker 监控）：检查 18 次，违规 0；节点 RSS ~258–263MB、Chromium 树 RSS ~1042MB、Chromium 进程 ~9、`MemAvailable` 2187–2260MB、温度 ~50–52°C、swap 活动 0.18–5.71 pages/2s；Chromium JS heap 100 段 10.7→16.1MB，1000 段 11.6→53.8MB。无 guard 触发。
- 冷重开为页面刷新后重新打开工作区；热重开为关闭/重新打开工作区；均从持久化 IndexedDB 恢复。

## 构建体积与懒加载（`ui-build-perf.json`）
- 基线记录（本轮懒加载前）：player chunk ~677.60kB raw / ~209.92kB gzip（>500kB 警告）。
- 本轮：player chunk **482.42kB raw / 141.60kB gzip**（raw -28.8%，gzip -32.5%）；初始入口 JS（index+client+player）合计 669.29kB raw / 200.12kB gzip；**构建无 >500kB 警告**，未调高 `chunkSizeWarningLimit`。
- 懒加载分包：audio-workspace 89.00kB/29.90kB gzip（含 ASR 工作区）、services 75.36/24.21、translation-workspace 68.66/20.51、text-workspace 43.08/14.97（含原文对齐辅助）、listening 22.42/8.32、account 12.02/5.34、asr-audio 压缩媒体提取 11.38/4.24。
- 真实 Chromium 首次加载与导航（gzip 静态服务，CDP encodedDataLength）：
  - 首次播放器：622.48ms；13 请求；总 encoded 808,688B（含开始播放的演示音频媒体）；其中 JS 220,403B、CSS 13,131B。
  - 首次 ASR 工作区：257.15ms；3 请求；encoded 33,756B（JS 31,369B、CSS 2,387B）。
  - 首次文本工作区：369.46ms；2 请求；encoded 17,737B（JS 15,553B、CSS 2,184B）。
  - 首次翻译工作区：407.07ms；2 请求；encoded 23,066B（JS 21,227B、CSS 1,839B）。
  - 导航第 1 轮（首次进入服务中心等）：2 请求、encoded 28,101B（JS 25,011B、CSS 3,090B）；第 2 轮：0 请求、0B。
- 播放宿主与事件计数（导航/懒加载期间持续播放 F-B）：
  - `controllersCreated=1`、`playerMounts=1`、`playerUnmounts=0`、`subscriptions=1`、`audioContextsCreated=1`、DOM audio 元素 0（播放使用 AudioContext/AudioWorklet 单宿主）；导航后会话仍 `playing`。
  - 活跃 interval 2 个保持稳定，active timeouts 0；监听器计数为 addEventListener 减去显式 removeEventListener 的近似活动计数（未计 once 自动移除），记录值约 452，不作为精确 DOM 监听器总数；未观察到控制器/定时器增长。
- 修复的布局回归：懒加载拆分 CSS 后，原 audio CSS 中全局桌面 rail 规则若丢失会使「设置」链接被底部播放 dock 遮挡；现已在主样式保留与基线等效的 `.studio .rail a` 桌面最小高度规则并通过 `test:account` / `test:text` / `test:audio` / `test:services` 回归。
