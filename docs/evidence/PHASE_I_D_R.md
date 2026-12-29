# I-D-R · 客户端自治验证

基准 6df62563e4d7f436b7de2a96ca9695bef4ca9b2d。原 I-D 每次 progress 生成事件、曝光、操作、payload、索引和远端事实，六小时占用 origin 459 MiB、SQLite 252 MiB。按 ADR-019 改为覆盖更新。用户授权取代 ADR-012 至 015 的永久历史义务，继续校验活动媒体与 CAS。依赖清理后 npm ci 成功。

## 实施进度

- I-D-R.0 共享验证、领域边界与基线修订。
- I-D-R.5–11、14 核心累计前缀、最新状态和独立服务端 CAS。原 99 项测试通过，A05/A12/A13/A19 的分页写入测试改验原子写入失败、幂等与损坏拒绝。
- I-D-R.1–4、12–13 本地 .gflux 和内容来源已接入播放器。隔离 API 的静态目录仅含应用壳、工作线程和 JS/CSS，无演示内容。[私人包测试](idr/private.txt) 覆盖授权登录、两端关联、七粒度、两类版本不兼容、改名、校验异常、离线重载。检查请求、账户导出、日志及 SQLite，无测试标记。首次账户测试因读取跨书最大 fence 选错书而超时，改按实际书位查找，[账户复测](idr/accounts.txt) 通过。
- I-D-R.7–11、14–15 [ADR-020](../adr/0020-bounded-recovery.md) 实施设备回执和冲突结算。真实 IndexedDB 的 [latest](idr/latest.txt) 用例覆盖旧游客、账户、重定向分支的写入中止及重试。1000 遍合成收听只有两次主线区间确认。1000 次策略和 100 次位置变化均保持单槽。[临时重听](idr/review.txt) 完成及中止后，核心主会话与操作前深比较相等。
- I-D-R.16 [10k 和 100k 调度](idr/engine.jsonl)、[分页窗口](idr/pages.txt)、[WSOLA 信号](idr/pitch.txt) 与 [媒体控制](idr/actions.txt) 已测。F-C 为合成窗口，定位测试 FLAC 请求为零。合成 [SQLite 文件](idr/scale.jsonl) 合并 50 次变化后写入，另有 [内存 SQLite 逐次 CAS](idr/direct.jsonl)。两组均保留一行书位和一行回执。原历史重放不再用于新版验收。
