# I-D 夜间补充验证

与[原实施报告](PHASE_I_D.md)合读。原 F-B 7200 秒测试启动时已捕获目标值，保留其独立进程、时钟和结果。新测试使用 Raspberry Pi 5 ARM64、隔离回环地址、临时 SQLite、Chromium 156。下列原始样本来自无头环境，物理输出、真机和人工听感 NOT RUN。

## 生命周期专项

06400f8 的账户界面每次改变界面语言都重建同步 effect，旧的被动书库连接未显式关闭。使用 scripts/night.mjs lifecycle 重复切换 10 次，FAIL，打开 12 次，关闭 0 次。修复 apps/web/src/player.tsx 和 database.ts，在同步完成后或空闲清理时关闭旧被动连接。相同断言 PASS，打开 12 次，关闭 10 次，保留当前库及另一册。该计数不表明浏览器 GC 必然泄漏。构建、lint、typecheck PASS。

## 复现及保护

在项目根、Node 24、已构建 dist 和系统 Chromium 下单独执行。禁止在有生产负载压力时追加规模测试。使用 nice -n 18 node scripts/night.mjs 加单个模式 lifecycle、relay、scenes 或 audio。音频目标 GF_SECONDS 默认 22200 秒。scripts/overnight.sh 参数为新建的私有空目录，仅用于在已有 soak 完成后自动接续，最长等待 50 分钟及 12 分钟资源检查，独立音频子进程最长 24600 秒。运行期间禁止替换构建。进程号、UTC 起点、版本、采样和结果分别存入 status、audio.jsonl 和 audio.err。中断后先查看原 PID 和末次时间，不向已有文件追加新运行。常规退出清理子进程和临时数据库。

历史测试使用 nice -n 18 python3 scripts/history-guard.py 10000 25000 50000 100000。仅合成设置操作。2 秒采样进程树，资源不足则停止。HTTP 计时包括浏览器请求事件开销，50ms 定时器反映调度停顿，不等同交互延迟。
