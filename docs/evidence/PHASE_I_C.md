# Phase I-C · Interactive Web Prototype
2026-12-28，从 17741db 开始，工程默认见 ADR-013。

## I-C.1
apps/web/src/controller.ts、audio.ts、public/render.js。串行输入，commit 后执行，token 与渲染代次隔离；按确认点恢复。工作区 npm run typecheck 通过。宿主 Chromium 156.0.8078.159 可启动，aplay -l 列出两路 vc4 HDMI。沙箱内浏览器启动失败，使用获准的宿主隔离配置。实际浏览器结果见下文。

## I-C.2
database.ts 以单一 readwrite 事务复算写集，检查 owner、12 秒租约、fence、revision 及策略版本。按主键查验双份会话头、当前提交水位、最近推进与部分证据，保留事件分页和历史索引。旧会话拒绝，不删除或自动重建。npm run typecheck 通过。尚无历史压缩或远程同步。

## I-C.3
保留原始 F-A 系列。scripts/speech-fixtures.py 仅重建两套自有测试书，读取 F-A.json 与原创 fixtures/F-B.txt。eSpeak NG 1.52.0 en-gb / cmn，155 wpm，ffmpeg 转单声道 16kHz FLAC。逐意群合成后按 PCM 样本计数，补齐不足 1ms 的帧后拼接，概括仅段级。真实文本与时间映射、SHA-256、来源、版本在 apps/web/public/F-{A,B}/book.json。F-A 13 锚点 18 资产，F-B 3 章 48 句 96 锚点 96 资产。tests/speech.test.ts 两例通过，含移除资产与不可用内部边界变体。reviewed 指测试结构可用，人工翻译、剧透、听感审核 NOT RUN。

## I-C.4
apps/web/src/player.tsx、art.tsx、style.css 实现中英响应式界面。双语阅读、独立辅助和原文、章导航、确认跳转、上一/下一、七粒度、自由步骤、重复、间隔优先级、语速、生效时机、主推进授权、预检和当前/待生效计划。时间条显示故事进度，媒体时间以当前可信分片为口径。屏幕截图见 [桌面](ic/desktop.png) 与 [移动视口](ic/mobile.png)。旧独立校准页通过 /?probe 保留。

## 设备、版本和复现

- Raspberry Pi 5 Model B Rev 1.1，aarch64，Debian 13.8，Node 24.24.0。Chromium 156.0.8078.159 和 Playwright 1.58.2，localhost 安全上下文。未连接外部语音服务。两路 HDMI 的 DRM 状态均为 disconnected，浏览器自动化使用静音输出端，Web Audio 实际解码、渲染、分析非零波形。没有扬声器录音或人耳评价。
- I-C.1 acd0c67，I-C.2 64b28ff，I-C.3 b28655e，I-C.4 486a8a6（含宿主与刷新修复）。测试脚本和间隔精度修订随本记录后续提交。原 I-A 通过 GF_BROWSER_EXECUTABLE=/usr/bin/chromium npm run probe:browser 复验，1.5× seek/pause，2.191161 秒暂停后 250ms 位置不变。此探针仅作兼容性检查。
- F-A 主线 13 个锚点，首句分两意群。F-B《夜渡》英文按空白计 1090 词、12 段。源文、两完整轨、独立辅助、媒体哈希及对齐见对应 book.json。全部 114 个 FLAC 资产按需读取及校验。生成器只面向这两套仓库文本，不处理用户导入。
- 在项目根目录执行下列命令。浏览器测试每个模式在独立配置及临时回环服务运行，默认 /usr/bin/chromium。长文需要数分钟。截图由 smoke 写入。故障仅在测试浏览器中注入。

```sh
npm run lint
npm run typecheck
npm test -- --maxWorkers=1
npm run build
git diff --check
for mode in smoke controls access gaps clock end ten timing meter boundary fault restart background storage long gold preserve; do
  node scripts/web-accept.mjs "$mode" || exit 1
done
nice -n 16 node --experimental-transform-types --max-old-space-size=192 scripts/bench-engine.mjs 10000
nice -n 16 node --experimental-transform-types --max-old-space-size=192 scripts/bench-engine.mjs 100000
```

## 追踪与实际断言

验收编号表示下列被测切面，跨阶段或人工项目另列，不从自动化推断完整产品通过。脚本中记录策略、操作和断言；tests/ 下保留 I-A、I-B、I-B-R 的纯逻辑与模拟适配器测试。

|需求及用例|浏览器模式 / 测试|观察与判定|
|---|---|---|
|GF-C03/P01/P02/G05，T01–05、T16、T18、T25|controls、boundary、long、plan|播放中依次切七种粒度；不可用内部切点拒绝，修复媒体后整体提交；三章连续完成。PASS|
|GF-P03–06/U02/U06，T06–09、T48–49|controls、gaps、clock、ten|重排、步骤覆盖、四类间隔、循环均可操作。最后一段 T×2→N全文→N概括→T，周期×2，读取 IndexedDB 实得 10 次 STEP_COMPLETED、9 次 GAP_STARTED、主推进仅 10/11/12 各一次。PASS|
|GF-P07/G01–03，T10–15、T17、T20–21、T51–52、T56、T58–59|controls、timing、gold、preserve、engine/review|立即、锚点、整组；旧代次回调被隔离，同一 token 变速后继续推进。连续替换 pending 并刷新恢复。已覆盖的前缀授权、随机回放见纯逻辑测试；未在真实页面穷举。|
|GF-P10/G03，T19、T27|access、end|英文 360px 视口，Space 触发；未授权 reduced 禁用应用，授权后概括整段 F=4，重听建立独立旅程。章节和下一单元显式跳过。PASS|
|GF-C01/C02/C07/R01–05，T22–24、T47、T57|speech、fixtures、ten、gold|双全文与概括同组，摘要范围不符明确阻塞。角色由 manifest 决定。三种源语言排列仅逻辑变体，人工语义 NOT RUN。|
|GF-G04/N02/N11，T31–34、T40、T53–54、T60|restart、fault、controls、storage、boundary|播放中刷新，关闭并重新启动 Chromium 后 F=1、fence=2、新 run 暂停。双标签接管、旧写者拒绝，404、损坏音频及写入 exposure 时真实 abort，重开未越过提交点。NaN 水位拒绝。PASS|
|GF-A01–03/N08，T38–39、T50|meter、timing、end|引擎没有生成入口，加载延迟 900ms 时无启动证据；1×/1.5× 接缝及输出计量见下。书末 F=13 时仍执行 N 和概括，之后 finished。真实听感待测。|
|GF-G06/N05/N09，T45–46、T55|storage、memory、review|真实联合键、outbox 和操作提交；模拟本地 no-ACK、日志脱敏、冲突识别。未测远端同步、断网重载静态资源或完整隐私审计。|
|GF-U01–05/N06/N07，T41–42、T44|smoke、background、access|1440px 桌面及 390px 移动视口截图，无横向滚动；真实隐藏、冻结 1.4s、再次显示后暂停。实际手机、蓝牙及跨浏览器未测。|
|GF-C06/N03，T37|F-C、storage、long|见下表。|
|T26、T28–30、T35–36、T43|NOT RUN 或部分|人工听感、翻译与剧透审查、完整安全验收、临时精听、多层嵌套执行、预设库未做。T30 仅有原有树结构与数值防御测试。|

## 测量记录

1. meter 在 AudioWorklet 与目标输出之间并联 AnalyserNode。四段峰值 0.233、0.615、0.581、0.247。1× 从 0→1786→4372ms，输出帧时间 1786、2586ms。1.5× 从 4372→7515→10461ms，输出帧时间 2095.33、1964ms。对应 performance.now 回调跨度 1749.5、2559.7、2089.5、1962.6ms。回调跨度受主线程调度影响。实际帧计时与原速区间均满足 ADR-012，不调整 2ms + 5% 容差。每段硬截止，连续片段复用缓冲和节点；未测物理声学边界误差或证明无缝。
2. storage 使用真实 IndexedDB 的 2000 次 continuous 设置事务，7611.7ms，单次 commit P95 5.8ms，最初/最后 200 次 P95 9.5/5.5ms，navigator.storage.estimate 使用量增量 13258752 bytes。两次同 revision 并发写一次 committed 一次 CAS_CONFLICT，接管后旧写入 STALE_WRITER。短时元数据压力，不能外推数小时历史增长。
3. F-C 复测使用原脚本，Node 进程采样最大值。每组 90 次，100 锚点窗口，冷重建窗口、热复用；与浏览器长文测试同时运行，非独占测量。无整书音频解码或 100k 条真实写入。未超候选 100ms。

|锚点|窗口|P95 ms|max ms|RSS bytes|heapUsed bytes|最大 load|
|---|---|---:|---:|---:|---:|---:|
|10000|冷|8.096|11.306|104022016|14378992|1|
|10000|热|5.547|8.181|99483648|14485848|1|
|100000|冷|6.009|11.647|98942976|14363392|1|
|100000|热|5.984|12.875|98942976|14658016|1|

4. long 使用 F-B 纯目标语章节、2.5×，三个章节 F=0→96，139.721s 后 finished。gold 和 preserve 从开头按 0.9× T → 1.5× N → 0.9× T 逐句播放，在 A17 已确认、母语步骤播放中分别申请取消或保留。首轮两路径分别 203.835s、212.6s，均从 F=18 进入段落后缀。随后配置目标 1.25×、重复与间隔及简化；不可拆概括预检阻塞后撤销，转章级纯目标语，暂停刷新到 F=20，再应用三句与原速 30 秒。切换路径与全书遍历为单独运行。

## 失败记录和后续边界

- 首轮刷新曾遇到 READ_ONLY。修正为同一标签 reload 使用 sessionStorage 的前 owner 重新取得租约并轮换 fence；普通新标签不继承写权。smoke、controls、restart 复验通过。
- 初次并发启动 Vite 测试服务有连接失败，改为单次测试专用 Node 静态回环服务器并在 finally 关闭。首次双标签脚本误用 browser.newPage，改用共享 context。Playwright 焦点模拟下文档仍 visible，后台断言失败；改用独立 Chromium 私有调试管道，检查真实 visibilityState 和 hidden→visible 事件后通过。重启测试使用临时用户目录，关闭并等待旧租约过期后重启，未模拟断电。
- 原 100ms 轮询导致界面 gap 偏长 5.7–98.8ms。调整为按截止时间唤醒，长 gap 每 500ms 至多一个常规检查点，按 performance.now 实际增量和 revision 核销。暂停恰逢到期时保留最多 1ms 防止误启媒体。clock 复测 repeat/step/cycle/repeat/step/unit 请求 800/600/700/800/600/500ms，DOM 实测 806.2/628.9/707.4/806.7/605.5/506.2ms。该测量含 UI 调度，未计听觉静音。gaps 暂停刷新、ten 组合复验通过。阶段浏览器输出保留于 [ic/browser.txt](ic/browser.txt)。
- 仅两本书的清单整体加载，按需解码当前资产，未做任意导入或大规模真实文本分页宿主。IndexedDB 仅检查当前头、当前证据链和最近主推进，非全库历史审计；未压缩或清理长期记录。原 Session v1 和裸 Checkpoint 安全拒绝，无自动迁移。每次回退建新 journey，历史仍在库中，无切回历史 UI。未实现服务工作线程缓存、账户和网络同步。无通用内容生产管线。
- 工作线程重采样会随速率改变音高。片段交接、解码和事务仍可能影响停顿；速率/暂停可保守重听未提交尾部。设备播放、人工审校、Autoplay 拒绝分支的真机测试、Firefox/WebKit、断电、手机前后台与锁屏、蓝牙及真实长期耐久 NOT RUN。完整 Phase I 产品门禁仍待评审。

## 交付核验
最终 npm run lint、npm run typecheck、npm test -- --maxWorkers=1、npm run build、git diff --check 均通过。7 文件 94/94（原 92 项与 2 项语音夹具测试）。另有 17 个 Chromium 模式按阶段实测通过。gold / preserve 复测分别 202.463s、212.619s，两次均在 F=18 进入段落，恢复后 F=20；长文主段运行于 486a8a6，调整间隔后单独复测 clock、gaps、ten。测试输出中的 404 为 fault 刻意注入。原 10k/100k F-C 虚拟压力、真实浏览器计量、人工/物理设备验收分别记录，不能相互代替。
