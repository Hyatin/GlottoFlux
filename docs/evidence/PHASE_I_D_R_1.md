# I-D-R.1 实施记录

起点 bc3fa189074cf35ebbbfdfc75e91bd40b1fa7c96，main 与 fetch 后 origin/main 相同，工作树干净。基线 105/105。ARM64 Node 24.24.0。未触碰生产库。
原代码 SQLite 复现 R01，A、B 各 10000 ms，换设备身份结算 A 时 [实得 30000](idr1/reproduction.txt)。原始对照保留。

R01 原因是 settle 仅看当前认证设备的最新回执。改用书位范围内的 token、原版本与三类差值查重，不接受客户端指定旧设备。SQLite v3 增加 base、amount、floor，覆盖及淘汰回执时提高不确定性下界。已测 107 项通过，包括同样复现返回 20000、重复结算、参数改变拒绝、重启、隔离、回滚及 32 条上界。安装 UUID 从 IndexedDB 恢复，localStorage 只作镜像，冻结头本地记录原生产者。旧包不补造身份。
