# Phase I-F · 播放器视觉与交互验收

起点 9df7025bb9d4f2add06499bee7253d31043f7f0f，main。目标为内部评审。未部署，未进入 Phase II。

- I-F.0–1 · cb8ec24 定义 [设计系统](../DESIGN_SYSTEM.md) 和 [ADR-023](../adr/0023-player-shell.md)。只读参考 Hyatin。浅蓝画布、独立深色语义变量、系统主题预初始化、本地波形标志和两幅原创 SVG 封面。
- I-F.2–5 · 257a0bf 和 3edbb86 引入 [共享播放宿主](../PHASE_I_F_SPECIFICATION.md)、桌面侧栏、手机底部导航、迷你播放、双语阅读、快速模式与树形编辑。首页复用当前作品和本机书库。未建历史推荐流。
- I-F.6 · daeb323 修正睡眠边界、模式保存及树转换。3edbb86 将主题初始化移至同源脚本，内嵌站点图标，CSP 仅给图片增加 data: 来源。保留脚本同源限制。
- I-F.7 · 2146178 及后续测试补充。程序构建对应 3edbb86。初版长测和部分音频回归按下文版本复用。分阶段日志中的 Git HEAD 排除了当时尚未提交的文件，不能当作完全相同的构建。

## 视觉复核

[本地打开图集](if/gallery.html) · [桌面总览](if/d-sheet.jpg) · [移动总览](if/m-sheet.jpg) · [手工验收](../OWNER_VALIDATION_I_F.md)

|场景|1440 × 900|390 × 844|
|---|---|---|
|同尺寸对照|[I-E](if/before1440.jpg) → [初稿](if/round11440.jpg) → [当前](if/d-player.jpg)|[I-E](if/before390.jpg) → [初稿](if/round1390.jpg) → [当前](if/m-player.jpg)|
|首页及书库|[首页](if/d-home.jpg) · [书库](if/d-library.jpg) · [导入](if/d-import.jpg)|[首页](if/m-home.jpg) · [迷你栏](if/m-library.jpg) · [导入](if/m-import.jpg)|
|收听与阅读|[沉浸](if/d-wide.jpg) · [跟读](if/d-lyrics.jpg) · [连续](if/d-reading.jpg)|[沉浸](if/m-wide.jpg) · [跟读](if/m-lyrics.jpg) · [连续](if/m-reading.jpg)|
|模式与编排|[模式](if/d-modes.jpg) · [四层](if/d-tree.jpg) · [预览](if/d-preview.jpg)|[模式](if/m-modes.jpg) · [四层](if/m-tree.jpg) · [预览](if/m-preview.jpg)|
|控制|[精听](if/d-focus.jpg) · [定时](if/d-sleep.jpg) · [快调](if/d-quick.jpg)|[精听](if/m-focus.jpg) · [定时](if/m-sleep.jpg) · [快调](if/m-quick.jpg)|
|设置|[账户](if/d-account.jpg) · [设置](if/d-settings.jpg)|[账户](if/m-account.jpg) · [设置](if/m-settings.jpg)|
|主题语言|[深色](if/d-dark.jpg) · [英文](if/d-english.jpg) · [深色英文](if/d-english-dark.jpg)|[深色](if/m-dark.jpg) · [英文](if/m-english.jpg) · [深色英文](if/m-english-dark.jpg)|

[离线](if/d-offline.jpg) · [资源失败](if/d-missing.jpg) · [冲突局部](if/conflict-notice.jpg) · [空搜索](if/m-empty.jpg)。空搜索不是完全无书，内置示例始终可见。

首轮修正封面英文副题溢出及手机标题、账户入口挤压。第二轮检查发现书名窄列、旧绿色残留、快捷面板过密和树形操作拥挤。后续分离首页，收折高级操作，缩略图省略副题，复查中英文、深色、焦点和抽屉。最终九组视口从 320 × 568 到 1920 × 1080，八路由 × 两种语言 × 两主题，共 288 次宽度检查，0 横溢。截图来自 Chromium 156.0.8078.159，检查覆盖代表性状态，未逐张人工审核全部 288 种组合。

## 播放与资源

[供审查的原始采样](if/tour.txt) 来自本阶段早期工作树，I-E 基线加初版 I-F 外壳。后续界面及站点图标修订未重跑 15 分钟。访客、F-B 真实 FLAC、章节目标语 1×、单步骤重复 12 次。首次收到帧后到末次采样 918.804 秒，累计 43,592,928 帧 ÷ 48,000 Hz = 908.186 秒。每分钟渲染计数均增长，报告错误 0，未观察到整段停滞，未单独计数短暂停顿。最终主线 33%，点击暂停后 Play 可见。访客无服务器确认或 Outbox 清空断言。未接物理输出探针。

100 次路由切换的中位数 22.5 ms，P95 70.9 ms，最大 79.4 ms，计量到动画帧可见目标视图标记。另测前进、后退、主题、语言、账户和每分钟跟读往返。AudioContext、Worklet 累计各创建 1 个，活动 setInterval 2 个，sessions.put 805 次，不能折算物理写入。JS Heap 7,516,448 → 导航后强制回收 5,404,084 → 结束未强制回收 30,696,164 字节。CDP 监听器 1122 → 411 → 5157。TaskDuration 0.987 → 56.669 秒，仅是目标页任务时间。长测没有逐分钟 RSS、温度和进程 CPU 数据。

[单独短测](if/audit.txt) 在最终程序上测量。F-A 约 10.021 秒稳定播放窗口，CDP 进程 CPU 增量 1.21 CPU 秒，约单核 12.1%。RSS 合计 991792 → 984800 KiB，温度 51.8 → 49.05 °C。进程求和可能重复计算共享页。暂停后再导航 100 次，强制回收下监听器 443 → 443 → 447，周期定时器 2，网络请求 11 → 11，sessions.put 16 → 16，JS Heap 4,776,460 → 5,194,704 字节。进程 RSS 1014032 → 1023296 KiB。另测精听与待生效切换后上下文与节点各 1。该对照不能排除长期泄漏，未追踪全部一次性计时器。

构建 player JS 169.39 kB（gzip 57.35），client JS 188.33 kB（59.14），player CSS 41.84 kB（10.85）。回环测试首次出现播放键时 Navigation 与 Resource Timing transferSize 合计 441827 字节，含已完成请求，非整书下载量。

## 首次失败及处理

- F22 先复现 StoryCursor 7 而母语仍在第一个锚点，旧判断得到 true，预期 false。改为绑定实际收听上下文，采用切片或组位置，主线闹钟在独立精听期间挂起。见 tests/shell.test.ts。真实场景句、组、章分别停在 2、3、7，触发播放到暂停为 1944、1422、4806 ms，非定时误差。另测取消、暂停到期、冻结恢复、隐藏和刷新。概括、父级预听和章末义务等分支含纯逻辑覆盖，未逐一硬件验证。
- 测试静态服务缺 readFile、分页替身路径缺少分隔符均已修复。旧导航选择器、抽屉遮挡、账户初始化、授权折叠面板及无布局盒焦点导致失败。修复测试操作顺序与实际焦点目标，保留原业务断言。移除两个 lint 未使用变量。早期一项批量编辑请求被自动审批拒绝，未执行该命令，独立保留各边界用例。
- 首次暂停导航请求数 14 → 114，追踪为同源 flux.svg 重取。图标内嵌后原零新增断言通过。原有账户同步及媒体资源仍用同源请求。
- gold 外层队列退出 143，子进程继续运行，接续资源监测并读取 PASS，未重复合并独立运行。账户任务因约两秒 944 交换页超过 256 页/秒保护停止，等待连续三次零交换后同阈值串行重试通过。保留内存 1 GiB、温度 75°C、磁盘 5 GiB 限制。

## 验收追踪

PASS 限于列出的测试范围。视觉为实现者复核，最终视觉签字待所有者。历史证据复用仅指同阶段早期构建的有效证据，I-E 截图只作对照。

|编号|结果|验证|
|---|---|---|
|F01|PASS|只读对照 Hyatin 变量与 tokens.css|
|F02|PASS|浅蓝中英截图|
|F03|PASS|桌面与移动深色截图|
|F04|PASS|audit 模拟系统主题变更|
|F05|PASS|两种本地 SVG 封面与波形标志|
|F06|PASS|桌面首页、侧栏与底栏|
|F07|PASS|移动主导航与抽屉，视口模拟|
|F08|PASS|tour 复用及 audit 单宿主|
|F09|PASS|移动书库与阅读迷你栏|
|F10|PASS|wide 截图及 tour|
|F11|PASS|audit 搜索夜渡只返回一本|
|F12|PASS|真实句界跟读与选句|
|F13|PASS|连续排版和语言控制截图|
|F14|PASS|audit 滚轮暂停跟随并返回|
|F15|PASS|audit 选句精听，controls 跳转恢复|
|F16|PASS|快速模式与待生效标识跨页|
|F17|PASS|library 复制、排序、收藏、删除、还原，conflict 发送中编辑与删除冲突|
|F18|PASS|practical 分组解组、独立间隔、指定推进和草稿校验|
|F19|PASS|shell.test 一至四层可逆、穿插移动，visual 四层截图|
|F20|PASS|无效草稿阻止应用，模式冲突保留本机修改|
|F21|PASS|review、practical 及 audit 保留主线、精听切页、资源失败|
|F22|PASS|shell.test、hidden、practical、audit，覆盖范围见上|
|F23|PASS|tour 复用浏览器前进后退|
|F24|PASS|十次播放九个间隔，只记 10、11、12；章末义务及媒体进度分离|
|F25|PASS|中英文矩阵与图集|
|F26|PASS|ux 和 access 焦点、空格及辅助推进授权|
|F27|PASS|audit 模拟减少动态效果，阅读跟随使用即时滚动|
|F28|PASS|pages 10k/100k 合成分页，跟读候选按钮至多 21，不代表十万份独立音频|
|F29|PASS|accounts、critical、branch-choice、conflict，真实回环 HTTP 与 SQLite|
|F30|PASS|private 私人包双浏览器接力、迁入与删除，339 请求标记命中 0，检查 SQLite、服务输出与导出|
|F31|PASS|长测和短测各一个上下文、一个工作节点|
|F32|PASS|暂停导航回收对照符合测试容差，长期释放仍需观察|
|F33|PASS|多轮截图与人工逐页复核，独立评审待办|
|F34|PASS|保留原 125 项，新增 20 项，串行 145 项与浏览器回归|

## 复现及边界

安装已在本阶段执行 npm ci --offline，依赖未改。npm run lint、npm run typecheck、npm test -- --maxWorkers=1、npm run build、git diff --check 均通过。构建后在有资源保护的隔离机器上依次使用以下入口。只在回环地址启动短期服务。截图脚本会覆盖对应证据，复测请用独立工作区。

```sh
GF_MATRIX=1 node scripts/visual.mjs
node scripts/visual.mjs audit
node scripts/gallery.mjs
node scripts/visual.mjs tour
node scripts/web-accept.mjs practical
GF_IE_SLEEP=1 node scripts/web-accept.mjs hidden
GF_IE=1 node scripts/private.mjs
GF_LIBRARY=1 GF_PRIVATE=1 GF_MEASURE=1 node scripts/night.mjs audio
GF_MODE_CONFLICT=1 GF_PRIVATE=1 node scripts/night.mjs audio
```

[串行结果摘录](if/regression.txt)。早期构建复用 smoke、pitch、fault、restart、storage、latest、background、meter、clock、gaps、end、ten、long、gold、critical 和 tour。后续主要为布局、导航及图标，未改调度证据。F-B 完整到 96，gold 与 preserve 都在位置 18 切换，结束位置 20。WSOLA 220 Hz 信号在 0.5–2.5× 实测 220–222.5 Hz，仅证明测试信号。最终播放器包在站点图标修订前后哈希相同，修订后重跑视觉、宿主、授权、账户分支和 preserve。

NOT RUN · 真机触摸、蓝牙、锁屏、物理扬声器、人工语言和听感、Safari、Firefox、正式 HTTPS、双设备同毫秒新建不同模式，以及独立设计评审。未做全套读屏审核。BLOCKED · 无持续环境阻塞，交换保护中断已单列。没有重新建立长期历史。当前没有单独的全库最近收听时间线，书籍收藏留在浏览器。私人包无通用封面字段时使用本机占位。手机上四层全展开仍需滚动。后续优先实机复核与长时间回收分析。

最终补测 · audit 再次通过。暂停导航 0、50、100 次后均为 443 个 CDP 监听器、2 个活动周期定时器、11 次累计请求、16 次累计会话 put。验证系统暗色与减少动画下播放键无过渡，四层分组复制、移动、删除、连续撤销后层数正确，草稿期间会话 put 未增加。两次独立短测不合并为一次长测。
