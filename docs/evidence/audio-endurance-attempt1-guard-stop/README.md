# 耐久测试尝试 1（资源守卫停止，不计入通过）

- 运行：2027-01-01T00:45:55Z 启动，planned 2100s，实际 470s 后退出码 2（status=guard_stopped）。
- 原因：`swapDelta 1708 pages > 512`。该轮脚本误以 `SwapTotal-SwapFree` 的 swap 占用变化作为项目阈值；项目其他守卫脚本（`scripts/text-perf.mjs`、`scripts/resource-check.mjs`）使用 `/proc/vmstat` 的 `pswpin+pswpout` swap 活动页增量。尝试 1 因守卫触发被停止并完整保留，不计入 30 分钟耐久通过。
- 修正：`scripts/audio-endurance.mjs` 改用项目一致的 swap 活动页增量阈值（≤512 pages），同时额外记录 swap 占用变化供诊断；不改变内存/温度/磁盘阈值。重新运行 35 分钟完整耐久于 `docs/evidence/audio-endurance/`。
