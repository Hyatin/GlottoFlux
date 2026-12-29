# I-D-R · 客户端自治验证

基准 6df62563e4d7f436b7de2a96ca9695bef4ca9b2d。原 I-D 每次 progress 生成事件、曝光、操作、payload、索引和远端事实，六小时占用 origin 459 MiB、SQLite 252 MiB。按 ADR-019 改为覆盖更新。用户授权取代 ADR-012 至 015 的永久历史义务，继续校验活动媒体与 CAS。依赖清理后 npm ci 成功。

## 实施进度

- I-D-R.0 共享验证、领域边界与基线修订。
- I-D-R.5–11、14 核心累计前缀、最新状态和独立服务端 CAS。原 99 项测试通过，A05/A12/A13/A19 的分页写入测试改验原子写入失败、幂等与损坏拒绝。
- I-D-R.1–4、12–13 本地 .gflux 和内容来源已接入播放器。隔离 API 的静态目录仅含应用壳、工作线程和 JS/CSS，无演示内容。[私人包测试](idr/private.txt) 覆盖授权登录、两端关联、七粒度、两类版本不兼容、改名、校验异常、离线重载。检查请求、账户导出、日志及 SQLite，无测试标记。首次账户测试因读取跨书最大 fence 选错书而超时，改按实际书位查找，[账户复测](idr/accounts.txt) 通过。
- I-D-R.7–11、14–15 [ADR-020](../adr/0020-bounded-recovery.md) 实施设备回执和冲突结算。真实 IndexedDB 的 [latest](idr/latest.txt) 用例覆盖旧游客、账户、重定向分支的写入中止及重试。1000 遍合成收听只有两次主线区间确认。1000 次策略和 100 次位置变化均保持单槽。[临时重听](idr/review.txt) 完成及中止后，核心主会话与操作前深比较相等。
- I-D-R.16 [10k 和 100k 调度](idr/engine.jsonl)、[分页窗口](idr/pages.txt)、[WSOLA 信号](idr/pitch.txt) 与 [媒体控制](idr/actions.txt) 已测。F-C 为合成窗口，定位测试 FLAC 请求为零。合成 [SQLite 文件](idr/scale.jsonl) 合并 50 次变化后写入，另有 [内存 SQLite 逐次 CAS](idr/direct.jsonl)。两组均保留一行书位和一行回执。原历史重放不再用于新版验收。

## 资源对照与接力阶段记录

- 代码 cd77deb 的应用与 0a46f27 的脚本在提交前工作树运行。驱动自动记录启动时的 HEAD 34f0db0。两个 Chromium 配置 [50/50 接力](idr/relay.jsonl) 通过，13 次存在待生效策略，最后一次从播放中关闭。3 次上传失败来自故障注入，未出现页面错误。测试 API 曾被终止并从同一临时库重启。不是两台手机。[语言切换](idr/lifecycle.jsonl) 打开 25 个 IDB 连接，关闭 23 个，抽样时还在使用的连接 2 个。
- [无网络监听](idr/baseline.jsonl) 和 [监听请求及响应](idr/listeners.jsonl) 在空白页各执行 3000 次回环 fetch。分别运行新的 Node 和浏览器进程，每 500 次在显式 GC 后取样。驱动 heapUsed 分别从 46.30 MB 到 47.93 MB 和从 46.30 MB 到 99.35 MB。两组末次页面堆均为 638076 B。差异显示 Playwright 长期监听可显著影响驱动堆，不能将此前 RSS 增量全部归为播放器，也不能排除其他增长。后续单页耐久改在测试页面封装 fetch，仅累计请求数、请求体字节、上传响应和失败数。未把计量注入产品。

检查发现旧版显式回退可产生 revision=0 的新旅程，未必已有独立服务端版本。已增加父版本处理及旧水位保守阻塞。旧 SQLite 缺少媒体进度对应曝光时整笔迁移回滚。新版 Outbox 标记增加 b，普通多书同步只检查有待发变化的书，避免周期性重读整个书库或请求不存在的演示内容。旧库保留兼容查找。

## 规模和内存对照

[真实 Chromium 持久配置](idr/database.jsonl) 中每次应用策略都走客户端事务。源为 0a46f27 加工作树的 pendingBooks 标记及 resource-check 脚本，在 v1 证据补强前已打包。新建单书，不经过 v1 分支。每 20 次间隔 100 ms，历时 908.34 s。无媒体，未连接账户服务。每档释放租约并重新连接后，读回策略修订和游标，再对 Session 作规范序列化比较。重连不包含进程启动或书籍读取。每档测量时先显式 GC，保持相同浏览器和 origin。每个用户的 sessions、heads、leases、outbox 各一行，meta 两行。

|策略提交数|逻辑状态 B|戳 B|origin 估计 B|IndexedDB 目录分配 B|重连及 claim ms|热读 ms|
|---:|---:|---:|---:|---:|---:|---:|
|100|3904|543|1026139|1048576|5.2|1.4|
|1000|3924|545|5378083|5402624|16.4|1.0|
|10000|3944|547|1604930|258048|4.3|3.1|
|50000|3948|547|3008009|3039232|4.2|1.3|
|100000|3964|549|4774995|4812800|6.8|2.3|

逻辑状态按 UTF-8 的 state 加 head 计，含有界副本，不含内容和浏览器索引。物理分配用 du -s -B1 读取独立 profile 的 Default/IndexedDB。未清理、重建或压缩测试库。1k 至 10k 的下降说明采样不单调。100k 仍低于 1k，不能由五个点推断物理硬上限。10k 至 100k 页面 GC 后堆约 1.38 MB，驱动约 52.45 至 52.59 MB，DOM 7 节点、5 个监听器。没有观察到与提交次数同比的 JS 堆增长。此数据不覆盖音频解码内存。

服务端另做两组。文件 SQLite 使用临时目录，设备 /tmp 为 tmpfs，按每 50 次变化送一个最新值，累计 200/1000/2000 笔真实 CAS，文件均 61440 B，空闲页 0，事务后 WAL、SHM、journal 均 0 B，末档每批 p50/p95/p99 约 0.35/0.98/1.40 ms。文件长度不代表 SD 卡写放大或同步落盘延迟。内存 SQLite 逐次执行 100000 笔，耗时 27.95 s，p95 0.41 ms，无 HTTP。状态戳均由 538 增至 540 B。两者不折算为真实收听时间。

F-C 纯逻辑每档 90 次，10k 冷/热 p95 为 4.05/2.46 ms，100k 为 7.30/14.27 ms，最大队列均为 1。100k 热样本慢于冷样本，测试期间有实际语音任务，未作原因归属。浏览器 10k/100k 加载分别约 221/158 ms。100k 首、中、末恢复戳 547/563/568 B。独立长书资产不在该测试范围。

## 综合浏览器回归

6a0e823 及[构建哈希与串行退出码](idr/regression.txt)，25/25 PASS。包含原 17 模式、private、accounts、branch-choice、latest、review、actions、pitch、pages。gold 与 preserve 各听 20 个双语检查点，末次日志分别 200.166 和 210.798 秒。十步组合 [ten](idr/ten.txt) 有九个间隔，三次主线区间确认。首次 timing 检查仍依赖已撤销的逐事件数组而失败，改查可信前缀墙钟与确认位置，保留缓冲、旧代次和变速约束，复测通过。

[账户](idr/accounts.txt) A01–A20 与 D-R01–05 测试组 PASS，D-R01 注入旧响应后重新加载至可播约 189 ms，非公网 SLA。200 次偏好设置提交后库文件仍为 65536 B。事务失败、丢失确认、API 重启、身份隔离、多书重试、接管、撤销、删除、冲突及[封存选择](idr/branch.txt)均有实际测试。负例中的 HTTP 400、401、409、429、503 为预期响应。

在 6a0e823 之后仅修改播放器书籍标识展示，增加 390 px 宽度和 UUID 不可见断言。私人包专项再次通过，124 个请求中正文及翻译样本、专用标记、路径、文件名、摘要、FLAC 和清单特征零命中，检查范围包括账户导出、服务输出与 SQLite 文件。请求检查基于 URL、Playwright 可见请求头与请求体，结合字段白名单和嵌套负例。未做全链路抓包或第三方安全审计。账号删除后隔离文件仍在且游客看不到。关闭隔离 API 前先加载应用壳和工作线程，关闭后游客 F-B 及账户 F-A 均继续播放并有本机时长增量。不声称浏览器首次离线安装可用。

[桌面播放](idr/private-desktop.png) · [移动视口播放](idr/private-phone-player.png) · [移动视口书库](idr/private-mobile.png) · [账户桌面](idr/desktop.png) · [账户移动视口](idr/mobile.png)。截图中为原创测试包及虚构测试身份。

## 语音对照一 · 公共来源

[原始采样](idr/audio.jsonl) · [分析](idr/public-summary.txt) · [旧 I-D 重新统计](idr/historical-comparison.txt)。2026-12-29 10:54:58–11:56:05 CET。8072585 的覆盖存储和账户 API，早于设备补计回执、私人包界面与后台索引优化。未重载页面，旧进程在后续编译期间继续使用原先已加载的 JS 与相同 F-B 静态资源。此组仍用 Playwright 监听网络。实际 Wall 3664.669 s，Worklet 174131640 帧 / 48000 = 3627.7425 s。1.25 倍、章级目标语、步骤 100 遍、周期 10 遍，反复使用测试章节。15 个样本，1270 次启动，进程内 1 个上下文、1 个节点、3 个计时器。0 渲染失败、0 旧代次复活、0 意外暂停、0 推送失败。结束本地修订与确认 10634，服务端 v246，Outbox 0，SQLite 57344 B，单行戳 583 B，本地头与会话 4014 B。248 个 API 请求，共 164425 B 请求体，不含 HTTP 头或响应。

旧 I-D 首个一小时采样与本组均已渲染 171272865 帧。旧浏览器 origin 估计净增 76169216 B，SQLite 增 42250240 B，1441 次推送。本组 origin 估计 147456 B 和 SQLite 长度在采样点均无净增长，241 次推送，较旧减少约 83.3%。旧日志没有总请求数或上传量，无法计算传输字节降幅。旧 6 小时全部样本折合每墙钟小时 origin 增约 77.24 MB，SQLite 增约 42.40 MB。脚本的 CPU 为进程组相邻采样的 CPU 秒差折算，并非全程积分。本组去除端点采样中位约单核 10.0%，旧组 13.3%。长测期间还有串行回归和合成测试，条件不完全相同。

[工程检查](idr/check.txt) 在 a6a6093 干净安装后执行。Node 24.24.0、npm 12.2.3、Linux ARM64、Chromium 156.0.8078.159。npm ci、lint、typecheck、单 worker 105/105、build、git diff --check 均通过。另启动 a6a6093 的独立私人包验证，分别计时。

## 数据所有权与边界

[运行架构和关系图](../SYSTEM_ARCHITECTURE.md#i-d-r-运行依赖) · [全部业务请求字段和包格式](../DATA_CONTRACTS.md#i-d-r-现行传输和本地格式) · [媒体协议](../CORE_PROTOCOL.md#i-d-r-证据生命周期) · [使用手册](../OWNER_VALIDATION_I_D_R.md) · [需求与旧测试追踪](../ACCEPTANCE_CRITERIA.md#i-d-r-测试沿革及新增门禁)。

|数据|客户端|服务端|
|---|---|---|
|TXT、正文、作者、译文、辅助、标签、锚点、语义映射、音频、时间表及文件路径|本机文件或私人 IndexedDB，路径不进入包|不接收|
|公共 F-A、F-B，合成 F-C|静态来源或合成窗口|允许单独静态托管，账户业务不读取|
|本地完整性摘要、处理端口授权与密钥|摘要在包内，密钥不进包，未实现外发处理|不接收|
|书籍身份、语义位置、策略、步骤、剩余义务|按用户和书位存储|不透明 b、edition、media 和最新状态戳|
|实际媒体 token、运行事件、曝光、诊断|短期校验及 32 条诊断，确认后折叠|不接收|
|三类有效时长|游客本地累计，账户冻结差值及尾差|累计值和有界去重回执|
|登录和偏好|标签会话、游客偏好|认证、设备、主动保存设置与最近版本|
|注销、删除、冲突|保留离线变化或明确选择封存。私人文件单独管理|撤销会话或删除账户所属记录|

API 去除 @glottoflux/application、core 和 adapters 的运行依赖。旧 apps/api/sync.ts 的导入清单、逐条 reproduce、分页恢复和操作历史写入被 exchange/settle 替换。纯逻辑仍保留事务增量和测试内存适配器。没有新长期服务。最新状态由本机核验，服务器不证明实际听过内容。同步会暴露随机标识间的关联、策略、当前位置、访问时间与累计量，并非匿名系统。账户间的浏览器隔离依赖正常应用授权，同源脚本、浏览器管理员和设备级攻击不在防护承诺内。

内容包按文件选择器读入，逐件校验后在独立 IDB 事务发布。常规播放保留一个包 Blob 引用及资产偏移索引，只读取当前音频片段所属的有界资产。临时 PCM 只缓存当前音频。兼容性选择 IndexedDB Blob，避免强制 OPFS 或持久授权文件路径。当前参考实现解析整个有上限的包头，未实现任意超大单包的随机索引分片。F-C 的按页加载只证明合成宿主。相同包重导和改名沿用 ID，A 同版同媒体保留偏移，B 换声丢弃偏移，C 异版拒绝，D 缺书只提示导入。独立处理相同原文不自动合并。若包作者错误复用版本 UUID，跨设备端无法通过服务器比较正文。请用可信包并保留离线副本。

## 可复现入口

在本项目根目录执行，Node 24、Chromium 路径 /usr/bin/chromium。每个浏览器命令单独结束后再执行下一个。使用临时用户和数据库。不要复用生产路径。日志目录不要提交。

```sh
npm ci
npm run lint
npm run typecheck
npm test -- --maxWorkers=1
npm run build
git diff --check
nice -n 18 node scripts/private.mjs
nice -n 18 node scripts/accounts.mjs
nice -n 18 node scripts/branch-choice.mjs
for m in latest review smoke access controls gaps clock end timing meter boundary fault restart background storage ten long gold preserve actions pitch pages
do
  nice -n 18 node scripts/web-accept.mjs "$m" || break
done
for n in 10000 100000
do
  nice -n 18 node --experimental-transform-types scripts/bench-engine.mjs "$n" || break
done
nice -n 18 node --experimental-transform-types scripts/bench-account.mjs
GF_DIRECT=1 nice -n 18 node --experimental-transform-types scripts/bench-account.mjs
for m in baseline listeners database
do
  nice -n 18 timeout 1550 node --expose-gc scripts/resource-check.mjs "$m" || break
done
nice -n 18 node scripts/night.mjs lifecycle
nice -n 18 timeout 680 node scripts/night.mjs relay
run=$(mktemp -d)
GF_PRIVATE=1 GF_SECONDS=3600 nice -n 18 timeout -k 15 4300 node scripts/night.mjs audio > "$run/private.jsonl"
node scripts/night-report.mjs "$run/private.jsonl"
```

并行观察同一次私人试验时，可在同一项目的另一个终端指定已有日志路径运行 node scripts/profile-sample.mjs 日志路径。仅 Linux，约每五分钟取样，最多 13 次。早期探针按独立 argv 匹配 Chromium 类型失败，兼容进程标题后采样。使用测试进程后代 RSS 合计，可能重复计算共享页。Cached 为整机缓存，不能归到本项目。不采集堆快照或个人凭据。

## 语音对照二 · 私人本地来源 PASS

[原始采样](idr/private-audio.jsonl) · [统计](idr/private-summary.txt) · [独立分进程与分配采样](idr/allocation.jsonl)。2026-12-29 11:56:44–12:57:51 CET，a6a6093，隔离静态目录没有演示书或私人包，客户端导入 21625385 B 的本地 F-B。与公共试验相同策略，章节目标全文 1.25 倍，100 遍、10 周期。未把两次运行拼接。单次从播放到暂停及确认 3664.576 s，真实渲染 174170040 帧 / 48 kHz = 3628.5425 s。15 个样本最大间距 300.229 s。复用第一章，语义游标在 32，最后 repeatIndex=39，仍有剩余义务。未宣称听完 1000 遍。

- 1270 次片段启动，1 个 AudioContext、1 个 Worklet、3 个定时器。0 意外暂停、0 播放故障、0 旧代次重新播放、0 推送失败。结束本机修订和确认同为 10636。每本书一行状态戳、一行回执。Outbox 至多 1，结束为 0。三类服务端有效时长为 3628379、0、0 ms。与渲染帧折算相差 163.5 ms，分别按确认片段整数毫秒和输出帧计，未回填差值。
- 状态头加 Session 最大 4135 B，状态戳最大 666 B。250 个 API 请求，246 次上传，UTF-8 请求体合计 192498 B，约 189 kB/墙钟小时。SQLite 长度与物理分配 65536 B，空闲页及抽样时 journal、WAL、SHM 均 0。首小时 241 次上传。清理前浏览器 origin 估计始终为 5513216 B。无头临时上下文没有可单独测量的磁盘 IDB 子目录，探针 idb=0 表示路径不可见。该估计低于包本身，不能用作真实内容容量。独立持久目录结果见前表。
- 温度 49.05–52.35°C，最低可用内存 2398 MiB，根分区最低 136.94 GiB。整机 swap 5274→5268 MiB。组 CPU 采样中位约单核 6.66%。与旧 I-D 设备负载、监测手段均有差异，不推断固定节能比例。

|MiB|开始|约 30 分钟|结束|
|---|---:|---:|---:|
|Chromium 子进程 RSS 和|1173.77|1266.80|1280.70|
|页面 JS heap|35.30|14.00|24.59|
|API RSS|105.92|102.05|103.73|
|测试驱动 RSS|163.41|120.42|124.42|
|测试驱动 heap|59.81|48.23|50.40|

分进程探针从约第 2 分钟至第 57 分钟另取 12 个样本。browser 226.8→227.4 MiB，renderer 合计 432.9→488.4→482.2，utility 225.5→314.4→317.7，GPU 93.1→92.7。前段增长主要见于 utility 和 renderer。抽样时 HTTP 缓存目录 81920 B，临时 profile 约 6.4 MiB。共享页重复计算等因素使两套采样不可直接相加。应用持有当前音频的单份 PCM、Worklet 和媒体代次，切书关闭宿主，移除定时器及页面监听，旧库连接可随 versionchange 关闭。本批不能证明不存在系统层或宿主层泄漏。

## 验收结论和边界

|门禁|结论|证据范围|
|---|---|---|
|R-S01–07、18–21|PASS|[私人包](idr/private.txt)、[账户](idr/accounts.txt)、client-first.test，真实 HTTP、FLAC、独立浏览器上下文和 IDB|
|R-S08|PASS|私人和公共各一次独立超 60 分钟真实帧渲染|
|R-S09–13|PASS|[latest](idr/latest.txt) 合成进度和真实 IDB，[review](idr/review.txt) 真语音，账户断网及恢复|
|R-S14–15|PASS|client-first.test 去重和冲突、[封存](idr/branch.txt)、[接力](idr/relay.jsonl)|
|R-S16–17|PASS|真实持久浏览器 100k 策略、内存及文件 SQLite、合成 F-C 位置和窗口|
|R-S22|PASS，限隔离样本|旧账户、游客、重定向分支、零修订回退、损坏回滚与重试。没有对真实用户库执行破坏性迁移|
|生产安全、远端授权、跨平台和真实设备|NOT RUN / BLOCKED|没有公网部署、正式 HTTPS、独立手机、蓝牙、外放、锁屏或耳听评审。本轮没有 Safari、WebKit、Firefox 真机结果|

旧压缩、重放、永久历史用例依所有者决策退役。合成 100k 锚点不等于拥有 100k 独立语音资产。WSOLA 仅以 [信号](idr/pitch.txt) 测频和帧长，[后台回归](idr/regression.txt) 及 [系统媒体动作](idr/actions.txt) 不替代真实锁屏和耳机。翻译、听感、物理音频、跨浏览器存储清退和多小时最终版本仍待人工或独立设备复核。未实现完整离线分支自动合并、独立精听工作区或处理管线。本阶段到此停止。

### 监听器诊断补充

私人长测 5–60 分钟的监听器样本在 384–909 之间，结束前两次升至 3847 和 4071。另以 GF_PRIVATE=1 GF_GC_PROBE=1 GF_SECONDS=100 运行[独立短测](idr/gc-probe.jsonl)，53cebb6 加仅供诊断的采样开关，渲染 119.32 s。暂停后 CDP 强制垃圾回收，计数 1393→259，JS 堆 11185804→5280628 B，DOM 节点仍为 1277。表明至少一部分为可回收对象。未对原长测强制 GC，不能据此推断原终点 4071 个监听器会全部释放。后续复核可定期比较相同暂停状态的 GC 后基线。没有提交堆快照。

## 变更与审阅

以 6df6256 为起点。57fc411 修订基线，8072585 轻量状态，34f0db0 私人包，cd77deb 迁移与封存，0a46f27 契约及规模门禁，6a0e823 旧凭证和回退，a6a6093 显示与隐私验收，53cebb6 公共对照。最终证据提交仅增加分进程、短测诊断及报告。完整文件清单可用 git diff --name-status 6df6256..HEAD 查看。远端最终 SHA 以交付时独立 ls-remote 为准。
