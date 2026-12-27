# Phase I-B
I-B.1–3 GF-P01/C03/R02/A02 → plan.ts → plan.test.ts T01–05/22–25/38/57 子场景。首次错误将 unavailable 定位 A00，改为 A03 后 lint/typecheck/test (56)/build 通过。虚拟元数据。

I-B.3–5 GF-P03–07/P10/G01–05/N01 → engine.ts → engine.test.ts。首轮 64 项通过，补充随机和回调拒绝回归。T06–21/27/31–34/40/48–52/56/58–59 纯逻辑子集。四类间隔按任务分界选择，虚拟时间，不代表音频精度。

I-B.6 GF-N02/N11/G06 → application/memory.ts → memory.test.ts T31–33/40/45–46/53–55/60 模拟部分。68 tests、lint/typecheck/build 通过。故障后仅允许 stop 和新 run 恢复。模拟单 journey，内存进程内有效，无真实租约到期。
