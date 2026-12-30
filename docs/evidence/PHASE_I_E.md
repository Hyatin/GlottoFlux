# Phase I-E 实施记录

起点 e70d3f3，fetch 后同 main，干净，基线单 worker 108/108。Node 24.24.0、npm 12.2.3、Chromium 156、Playwright 1.58.2、SQLite 3.54.1。

## 阶段进度

- I-E.0 设计 c1f040c。[规范与流程](../PHASE_I_E_SPECIFICATION.md)和 [ADR-022](../adr/0022-hierarchy.md)。
- I-E.1 执行与估时 675e328。平面定义无迁移，分层额外保存最多三个子帧。状态戳版本 2 与平面版本 1 并存。父级从任意可靠边界开始，子级按父上界分割。恢复时检查层级和每个子范围是否可由本机分区得到。整层循环按乘法估时，调度只查下一项。
- I-E.2 模式协议与账户设置 3eb29b2。八个角色模板，用户库 32 个配置以内，60,000 UTF-8 字节上限。收藏、隐藏、排序、账户隔离、明确迁入、CAS 和离线副本。没有额外 SQL 表及配置版本流水。
- I-E.3 1cc3fa5、ddf54bd。单独的精听身份共用一个宿主，按角色写累计值，独立事务复验且强制空账本。试听和讲解同样无推进权。刷新只恢复主线。
- I-E.4–5 9fb5d1c。模式和高级编辑器共用草稿，快捷操作可立即、当前片段后、最外组后生效。复听保留优先，已完成前缀需要用户明确授权。定时按截止时间或语义边界暂停。
- I-E.6 703b1ba、e4aac5d、0000ca8。浏览器测试脚本、压力、资源监控、[人工验收](../OWNER_VALIDATION_I_E.md)。使用独立 HTTP、临时 SQLite、Chromium、IndexedDB、真实原创 FLAC。所有浏览器结果仅代表本机无头环境。

## 所有权和兼容性

|数据|本地|账户服务|生命周期|
|---|---|---|---|
|书、正文、语义映射、音频|用户内容库|无|用户导入与删除|
|当前主线、活动和待生效策略、栈、偏移|IndexedDB|允许字段戳|按书覆盖|
|模式、名称、收藏、排序|按账户或游客隔离的浏览器存储|账户 settings.modes|主动编辑，CAS 单值，游客不上传|
|编辑、精听、循环、定时、估时|内存|无|标签页或操作结束|
|有效时间|本地尾差与发送中批次|三角色累计值|沿用 I-D-R.1 有界回执|

原始主线内容不随模式同步。名称是用户主动输入的字段，界面提示同步范围。保存默认设置或删除模式不改变已执行的另一份策略。旧客户端无法解析新戳，须升级。

## 复现

运行 npm ci、npm run lint、npm run typecheck、npm test -- --maxWorkers=1、npm run build、git diff --check。专用脚本以项目根为目录，单独串行运行，先检查资源条件。在临时测试目录保留原始输出，入库仅保留脱敏摘要。

```sh
node --experimental-transform-types scripts/bench-engine.mjs 10000
node --experimental-transform-types scripts/bench-engine.mjs 100000
GF_PRIVATE=1 GF_MEASURE=1 GF_DAY=1 nice -n18 node scripts/night.mjs audio
GF_PRIVATE=1 GF_MEASURE=1 GF_LIBRARY=1 nice -n18 node scripts/night.mjs audio
GF_IE=1 nice -n18 node scripts/private.mjs
nice -n18 node scripts/accounts.mjs
nice -n18 python3 scripts/ie-guard.py
```

保护条件为可用内存 1 GiB、温度 75°C、剩余磁盘 5 GiB、换页每秒 256 页。长测每 2 秒检查，最长 4050 秒。不要在现有长测运行时重复启动。

## 失败与修复记录

1. 初次合并执行后继逻辑多一处闭括号。后续选择器联合类型和空主步骤类型检查分别报错。修正分支和类型收窄后通过。
2. hidden 首次在媒体按钮显示但 Media Session 尚未注册时检查失败。等待注册后仍断言按钮必须可用，实际切换标签及冻结复测通过。
3. 首次 day 的测试采样遇 SQLite 写锁，读取连接增加 2 秒 busy_timeout。两轮短场景通过后再增加长一点的双语、讲解、离线保存和循环用例。
4. 私人离线恢复测试点击暂停后立即读到 playing。改为等待界面完成暂停，再独立断言数据库为 paused。重测通过。
5. 评审代码时发现母语讲解不允许作为主步骤。改为独立 review_only，拒绝精听账本写入，新增三类角色测试，未放宽正常主推进条件。

## 测量边界

[合成压力](ie/bench.jsonl)每种规模只构造当前 100 锚点窗口，四层每个位置 36 次，切换耗时不含构造窗口、解码、网络和写盘。按实测最大值列出 Session 和戳序列化字节。一次发出一个 load，没有预先展开任务。

|锚点 / 位置|P50 ms|P95 ms|最大 ms|估时 P95 ms|戳 B|Session B|
|---|---:|---:|---:|---:|---:|---:|
|10k 首|2.44|3.84|4.84|3.67|867|2054|
|10k 中|2.31|3.02|3.18|2.68|894|2111|
|10k 尾|0.41|0.61|0.66|0.14|898|2117|
|100k 首|2.47|3.73|5.53|3.77|867|2058|
|100k 中|2.34|2.84|2.88|2.76|904|2135|
|100k 尾|0.42|0.61|0.78|0.13|908|2141|

四层样本 RSS 首尾差 0–1.5 MiB。另测 30 次旧控件粒度调整到第二帧 P50/P95/max 33.3/35.4/35.9 ms。1000 次合成重复与 1000 次策略调整后均为 sessions、heads、leases、outbox 各 1，meta 2，浏览器估算 524288 B。不代表千次真实发声。

## 两轮实际操作

[场景采样](ie/day.jsonl)。无服务器书籍的隔离站点导入 21625385 B 私人 F-B 原创测试包。先运行分层、临时重听和丢弃测试上传，再运行两轮。按采样先后主线为 2、5、5、6、9、9，三层离线时各有一个 Outbox，本地 Session 加头部 6045 / 6069 B。两轮定时停止并确认后 Outbox 均为零。最终服务端版本 38，目标语 84476 ms、母语全文 18262 ms、辅助 27390 ms。重载后渲染计数重新起算，不将单页累计值相加冒充连续耐久。离线时 stats.bytes 对应服务端上次已确认戳。

A 章节目标语 1.25×，B 逐句目标两次、母语一次、目标一次，推进至少三个锚点。C 使用三层，意群重复，保留外组段落。D 试听、上一句讲解 0.75× 三遍、意群循环暂停继续。E 记录待生效外层切换，再立即替换，精听退出换纯目标。F 段中概括须授权前缀，确认主线不回退。G 使用测试上下文断网保存并恢复，核验 SQL 模式和本地游标。I 睡前自定义 0.06 分钟暂停。H 独立私书双浏览器脚本，先缺书再导入同包、恢复原栈、新 run、回到原设备。场景是加速安排的真实交互，不代表一整天连续运行。

## 实际界面

[桌面](ie/desktop.jpg) · [移动视口](ie/mobile.jpg) · [模式与估时](ie/modes.jpg) · [快捷设置](ie/quick.jpg) · [命名及层级](ie/layers.jpg) · [精听](ie/focused.jpg) · [待切换](ie/pending.jpg) · [范围阻塞](ie/unavailable.jpg) · [定时](ie/sleep.jpg) · [英文深色](ie/english-dark.jpg)。账户和内容均为测试专用。

## 60 分钟真实语音门禁 · PASS

断点续作，复用同轮 [15 个样本和结束标志](ie/hour.jsonl)。源码 0000ca8eb0125940dd6187ba1639d40e0692ae2c。原日志 UTC 2026-12-29 22:30:39.750 启动，23:31:37.280 结束，退出码 0。计时起点在账户和包准备后。单次浏览器任务运行 3653.8068 s，真实 Worklet 输出 173416065 帧 / 48000 Hz = 3612.8346875 s。差 40.9721 s 包含操作、间隔、加载和暂停等，非纯解码耗时。开场分层、精听、网络故障与恢复，主体按章节 1.25×、100 遍、10 周期编排，中间切回分层再回章节。重复使用原创 F-B FLAC，不是 60 分钟不同素材。浏览器未使用物理扬声器验收。

|观测量|起段 10.88 s|中段 1822.20 s|末段 3653.81 s|
|---|---:|---:|---:|
|Chromium 子进程组 RSS KiB|1331040|1415104|1427680|
|API RSS KiB|109920|112928|114656|
|驱动 RSS B|187236352|127549440|132268032|
|页面 JS Heap B|39376515|26084332|14769855|
|IndexedDB 分配 B（含测试包）|22028288|22130688|22736896|
|SQLite 文件 B|69632|69632|69632|
|服务端单行状态戳 B|659|637|665|

- 采样峰值 Chromium 1438656 KiB，系统可用最低 2342240 KiB，温度 49.05–53.45°C，采样换页峰值约 0.20 页/s。进程组 CPU 取两次观测间累计 CPU 秒差，首样本 43.8%，中间样本 6.7–16.6%。未触发保护。内存先升后波动，单次记录不能证明没有泄漏。
- 采样 AudioContext、Worklet 各 1。9426 次媒体进度、1307 次启动，无失败、过期代次、异常暂停或停滞报告。终态 paused，StoryCursor 64，revision 与 ack 均 10742，服务端 v251，Outbox 清零。累计目标语 3611528 ms、母语全文 1200 ms、辅助 0 ms。累计证据与输出帧独立计量，差约 107 ms。
- IDB 探针读事务 10109、读写事务 6867、保存 4426、事务中止 0。Session 加头部 4012–4156 B。Outbox 0–1、设备回执 1、状态戳 1 行。SQLite 写计数 253，API 调用 258、成功响应的 push 251、开场故障注入 3 次 push 失败，API 请求体共 199728 B。末次本地提交到触发约 22.3 ms，触发到确认约 20.7 ms。
- SQLite 文件净增长 0 B，最终 journal/WAL/SHM 观测均为 0。浏览器存储估算末值 22701660 B，包括 21625385 B 导入包及其他开销。IDB 分配首末净增 708608 B，峰值 23408640 B。进程 write_bytes 末次可见值 API 25067520 B、浏览器 113213440 B、驱动 458752 B，另有 1 个不可读进程。不能将其视为物理介质写入，也不能从文件净增量推算写入总量。

## 中断位置

上轮在耐久正常退出后尝试串行启动 library、ten、long、gold、preserve。自动审批因使用额度耗尽无法完成，原调用 BLOCKED，未创建五项结果日志。重新核对监控脚本及目录后，原命令经正常审批执行。没有重启耐久或拼接渲染时长。

## 验收追踪

L 为 [核心自动化](../../tests/layers.test.ts)，D 为 [day 与 library](../../scripts/night.mjs)，W 为 [浏览器回归](../../scripts/web-accept.mjs)，P 为 [补充交互](../../scripts/ie-accept.mjs)。A 为 [账户](../../scripts/accounts.mjs)，H 为 [私人接力](../../scripts/private.mjs)。PASS 限表中具体断言，不延伸至其他平台。前期 I-E 同阶段记录与续作实测分列，I-D-R.1 证据只作历史对照。

|编号|结果|覆盖及边界|
|---|---|---|
|E01|PASS|W controls、H 七粒度，duration 依原速|
|E02|PASS|L A、C，段落中逐句|
|E03|PASS|L E 和 D 三层，B 在 F-A 缺整段讲解时正确阻塞|
|E04|PASS|L F，章、段、三句、句，逐片恢复|
|E05|PASS|L C、E，父级前置、后置与不同子组|
|E06|PASS|L 四层逐片成本与步骤、祖先周期重复|
|E07|PASS|L 每次推进必须是主任务，显式主步骤由 P 补测|
|E08|PASS|L 首章每锚点恰一次，W ten 第十至十二锚点记账|
|E09|PASS|L 固定种子 NOW，D 替换策略|
|E10|PASS|D NEXT_CYCLE 待生效，L 外组边界|
|E11|PASS|L 取消及保留，W gold / preserve|
|E12|PASS|D 新建并保存，名称与配置白名单 L|
|E13|PASS|library 复制、重命名、置顶、收藏、删除、隐藏恢复|
|E14|PASS|library 删除播放中的副本，原活动策略继续|
|E15|PASS|A 服务重启后独立浏览器读取库、DOM 确认模式项|
|E16|PASS|D 上一句，W review 自动完成和手动退出|
|E17|PASS|D 精听使用 0.75×，不更改主策略|
|E18|PASS|D 讲解三次，L 目标、母语全文、讲解逐项无账本|
|E19|PASS|D 意群局部循环|
|E20|PASS|D 试听及精听后原主栈一致，W review|
|E21|PASS|D 精听时选择返回后应用纯目标，主线不变|
|E22|PASS|D 循环开启、暂停、恢复及主动退出|
|E23|PASS|D 刷新前后栈一致，H 跨浏览器恢复，L 逐片重建|
|E24|PASS|D 断网创建分层模式，恢复网络后核对 SQL 配置|
|E25|PASS|L 逐片核对剩余时长与间隔，半步及缺资源，D 实际语音界面。估计为理论媒体时间|
|E26|PASS|D 八种宽度，W ux 键盘、移动快捷控件，限视口|
|E27|PASS|D 可视化添加子粒度、设置区间、命名及应用|
|E28|PASS|L 整段讲解不可用，D 概括前缀授权，W fault / boundary|
|E29|PASS|10k / 100k 窗口重规划、估时与恢复，W pages 分页|
|E30|PASS|W latest 合成千次操作、四层字节、真实 60 分钟单行状态|
|E31|PASS|H 295 请求、SQLite、服务输出与导出无标记，L 拒绝内容字段|
|E32|PASS|D 两轮实际交互，H 单独接力。未模拟完整自然日|
|E33|PASS|原 108 项、七粒度和双语路径|
|E34|PASS|平面戳 1 原样读写，L 新戳 2，W latest 旧库安全迁移|
|E35|PASS|A 已删除模式的旧版本提交 HTTP 409，D 离线重连|
|E36|PASS|D 试听前后栈一致，L review_only 无推进|
|E37|PASS|L 四层过大乘积、交叉区间、随机非法范围|
|E38|PASS|L 11/21/31/41/47 ms 黄金边界，W clock 四种间隔实测|
|E39|PASS|W controls 接管、restart 新 fence，A 多账户与冲突|
|E40|PASS|D 两次自定义计时后暂停并确认，其他定时场景见下文|

## 断点续验与最终门禁

[脱敏输出](ie/regression.txt) · [模式创建](ie/create.jpg) · [模式管理](ie/management.jpg) · [移动分层编辑](ie/mobile-editor.jpg) · [人工复验](../OWNER_VALIDATION_I_E.md)

- PASS。原先受阻的五项均完成。library 覆盖复制、改名、收藏、排序、隐藏和恢复、播放期间删除模式及默认与本书作用域。剩一个自定义模式时配置占一行 618 B，不能据此推算满库大小。ten 播放 10 次、9 个间隔。long 完成 F-B 第 96 个锚点，用时 139.623 s。gold 与 preserve 在 18 至 20 的切换路径分别用时 200.780 和 211.298 s。
- PASS。运行 node scripts/web-accept.mjs practical。首次 FAIL 源于测试定位到折叠区内的主路径控件，改为定位正在编辑的层级后复测通过。覆盖子层增删、显式主路径、两周期、子层 375 ms 重复间隔、非法草稿阻塞、精听后继续播放、离线刷新安全暂停及母语 FLAC 404 后保留原栈。中文和英文、亮暗主题各在 320、360、390、412、768、1024、1366、1920 px 检查日常、快速与高级面板，32 组无横向溢出。续作期间产品样式修正了深色主题对比度，未改动耐久所测调度或音频代码。
- PASS。F-A 首句 4372 ms ÷ 2.5 = 1748.8 ms，步骤、外组、章显示 0:01、0:01、0:07。句末、组末、章末分别停在游标 2、3、7，从播放到暂停实测 1943、1413、4912 ms。另测取消、暂停期间计时、CDP 冻结和恢复、刷新无自动播放。GF_IE_SLEEP=1 node scripts/web-accept.mjs hidden 实测开启后台后切换标签，0.07 分钟定时在隐藏时暂停。
- PASS。GF_PRIVATE=1 GF_MODE_CONFLICT=1 node scripts/night.mjs audio 使用独立浏览器上下文。A 离线编辑，B 删除，A 重连后显示冲突、本机修改保留、远端没有复活。精听循环启动 3 次、359424 帧，主线保持 0，Outbox 归零。
- PASS。沿用本阶段 npm ci，依赖未变。4242c28 对应源码最终执行 npm run lint、npm run typecheck、npm test -- --maxWorkers=1、npm run build、git diff --check。11 文件 125/125，测试 5.20 s，构建 1.82 s。基线 108、阶段中间 119 和 122 不与最终数量相加。耐久、两轮场景和未受影响的专项采用本阶段相应提交实测，未重跑历代所有独立脚本。

## 评审边界

预计时间按当前活动策略计算，未计未来待切换策略、网络、解码和人工停顿。当前单元以当前步骤展示，未单列每个内层小组的合计。超出 2048 预算时不保证可估，循环无固定终点。模式库整体 CAS，冲突需用户处置，不自动合并。场景 A–G、I 与独立 H 接力各两轮，不代表连续两日使用。

NOT RUN。未逐一实际等待 10–60 分钟每个预设，未验证操作系统真实休眠、真机触摸、锁屏、蓝牙、扬声器、人工听感及语言质量、Safari、Firefox、正式 HTTPS。无头 Chromium 的渲染、视口和 CDP 结果仅适用于所测环境。建议进入 I-E 独立评审，保留上述产品门禁。

## 本阶段提交（本证据归档提交另见 Git）

- c1f040c docs: define hierarchical listening contracts and recovery boundaries
- 675e328 feat: schedule bounded semantic layers, restore frames and fold remaining listening time
- 3eb29b2 feat: store named listening modes in a bounded versioned settings slot
- 1cc3fa5 feat: isolate focused playback and settle verified exposure by role
- ddf54bd fix: exclude isolated review from story advancement including native explanations
- 9fb5d1c feat: add daily listening controls, layer editor, mode switching, focus and sleep timer
- 703b1ba test: exercise mode CAS, nested handoff, user scenarios and four-level scaling
- e4aac5d test: guard finite endurance and verify mode management during playback
- 0000ca8 docs: specify listening lifecycle, owner validation and compatibility
- 59a14bd fix: improve dark theme contrast and exercise focus and timer boundaries
- b8b877b test: verify setting scopes, nested obligations, chapter costs and stamp compatibility
- 4242c28 test: verify offline mode conflicts and real focused playback looping
