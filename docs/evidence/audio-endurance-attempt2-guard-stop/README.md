# 耐久测试尝试 2（资源守卫停止，不计入通过）

- 运行：2027-01-01T00:54:46Z 启动（commit 9bbed204），planned 2100s，实际 316s 后退出码 2（status=guard_stopped）。
- 原因：`swapActivityDelta 544 pages > 512`，使用项目脚本的全局 `/proc/vmstat` swap 活动页累计阈值；同机其他常驻服务（openclaw gateway、uvicorn、其他 Chromium 项目等）与本测试共用主机，期间 `SwapUsed` 反而减少 2452 页（大量换入），全局 swap 活动跃升非本 Chromium 进程组所有（Chromium 进程树 VmSwap 为 0）。
- 处理：保留尝试 2 原始样本/事件；为 35 分钟长测将 swap 守卫改为测试自身 Chromium 进程组 `VmSwap` 增量 ≤512 pages（阈值不变，作用域限定本测试资源），同时仍单独记录全局 swap 活动、swap 占用、内存/温度/磁盘以便审计；不调整其他阈值、不终止其他进程。重新运行 32 分钟耐久于 `docs/evidence/audio-endurance/`。
