# ADR-012 · I-B-R 完整会话与媒体所有权

取代 ADR-011 的 Session v1 和 GF-DATA §4 的设备单列序号作用域。Checkpoint v1 仍是 Session v2 的组成部分。裸检查点或旧会话不可直接恢复。旧 Scheduler、CheckpointStore、CommitTransaction 仅保留兼容类型。运行路径采用 SessionScheduler、SessionStore、SessionTransaction。校验会话形状后，持久化恢复另须核对事件、曝光、故事账本与版本事实。

本地操作唯一键为 (deviceId, journeyId, localSequence)，localSequence 取该旅程提交 revision；允许空洞。相同键不同内容是冲突，跨设备或旅程不得取最大故事位置。payload v1 data 采用带 intentVersion 的操作意图，携带事件、账本、策略及媒体引用。已有摘要不能反推操作，需旧日志显式迁移。

只有 playing 的旧 focus 拥有物理控制权。准备下一任务不转移所有权。每次替换必须先 stop 原 token，或同 epoch 同资产连续片段以 handoff 在边界原子换 token。宿主负责片段硬边界及失败时停播。提交完成后才串行执行命令。每次新 token、缓冲结束、seek、原位变速后须从确认点 started；变速前先结清旧速率区间。每段有效墙钟与媒体差值/速率的允许误差为 2ms 加 5%，仅工程初值，I-C 必须用真实采样校准。
