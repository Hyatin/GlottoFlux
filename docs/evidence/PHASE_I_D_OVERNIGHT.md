# I-D 夜间补充验证

与[原实施报告](PHASE_I_D.md)合读。原 F-B 7200 秒测试启动时已捕获目标值，保留其独立进程、时钟和结果。新测试使用 Raspberry Pi 5 ARM64、隔离回环地址、临时 SQLite、Chromium 156。下列原始样本来自无头环境，物理输出、真机和人工听感 NOT RUN。

## 生命周期专项

06400f8 的账户界面每次改变界面语言都重建同步 effect，旧的被动书库连接未显式关闭。使用 scripts/night.mjs lifecycle 重复切换 10 次，FAIL，打开 12 次，关闭 0 次。修复 apps/web/src/player.tsx 和 database.ts，在同步完成后或空闲清理时关闭旧被动连接。相同断言 PASS，打开 12 次，关闭 10 次，保留当前库及另一册。该计数不表明浏览器 GC 必然泄漏。构建、lint、typecheck PASS。

## 复现及保护

在项目根、Node 24、已构建 dist 和系统 Chromium 下单独执行。禁止在有生产负载压力时追加规模测试。使用 nice -n 18 node scripts/night.mjs 加单个模式 lifecycle、relay、scenes 或 audio。音频目标 GF_SECONDS 默认 22200 秒。scripts/overnight.sh 参数为新建的私有空目录，仅用于在已有 soak 完成后自动接续，最长等待 50 分钟及 12 分钟资源检查，独立音频子进程最长 24600 秒。运行期间禁止替换构建。进程号、UTC 起点、版本、采样和结果分别存入 status、audio.jsonl 和 audio.err。中断后先查看原 PID 和末次时间，不向已有文件追加新运行。常规退出清理子进程和临时数据库。

历史测试使用 nice -n 18 python3 scripts/history-guard.py 10000 25000 50000 100000。仅合成设置操作。2 秒采样进程树，资源不足则停止。HTTP 计时包括浏览器请求事件开销，50ms 定时器反映调度停顿，不等同交互延迟。

## 顺序接力与故障

[接力记录](id/night/relay.jsonl) PASS。构建对应 5324fc9，启动时 HEAD 仍是 06400f8 加未提交的被动连接修复。测试脚本和构建在提交过程中未替换。2026-12-29 UTC 00:09–00:14，F-B 两个独立 BrowserContext 交替，注册后 50/50 轮交接成功。真实 HTTP、SQLite、IndexedDB。每轮核对原旅程、新 run、同一游标、策略、待生效请求、重复索引及无声暂停。13 次带待生效策略，8 次通过实际接管确认，末轮从播放状态关页交接。主线只到锚点 5，这测的是频繁接力，不是长文吞吐。10 个间隔样本的 API 会话均为 1。

第 4、6、8 次播放分别在隔离上下文断网、服务端成功后丢弃响应、终止并重启专用 API。记录 3 次 push 失败，页面异常 0，重试确认后交接。最初三次脚本调试因快速重登时等待游客播放入口、未确认只读接管和退出后等待游客播放入口而超时。改为检查退出身份清除，在授权测试上下文间确认接管，未绕过租约。这些未完成的运行不计入正式序列。

沿用同轮[账户专项](id/account.txt)、[分支](id/choice.txt)和 [fault](id/regressions.txt) 已有证据。分页中途版本变化、恢复中断后从 48 续拉、另一册离线队列、远端冲突保护、SQLite 触发器中止、FLAC 404 和 IndexedDB abort 分开验证，未宣称全部注入同一接力序列。[连接计数](id/night/lifecycle.jsonl) 仅统计显式 close 调用。
