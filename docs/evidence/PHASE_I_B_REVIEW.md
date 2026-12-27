# Phase I-B-R · Engine Review & Hardening

2026-12-27。0.2.0-baseline，起点 25b10255e3790ddb7662de15c4869fbe32a487bf，修复 f56a7d2737739e2cf0144987be35c84a947ae7e6。Raspberry Pi 5 Model B Rev 1.1，aarch64，Debian 13.8，Node 24.24.0。未进入 I-C。

## 复现及结果

在原始引擎先运行 tests/review.test.ts 初始九例，9/9 失败。R03 最初直接改变内存窗口，最终测试还重算摘要并通过 loadFixture。R06 原提交的 operationId 本来就区分旅程，失败断言针对缺失的序号作用域及可移植意图。第一轮修复后 82/83，余 R06。补写事务后 83/83。最终 6 个文件、92/92 通过，保留原 74 项，新增 18 项。原模拟驱动在新任务发出 started，并相应递增序号，保留原行为断言。新增测试独立拒绝缺少 started 的进度。

|回归 ID 与需求|复现与原因|修复及 tests/review.test.ts 证据（均通过）|限制|
|---|---|---|---|
|R01 GF-P06/N08|T×2，1000ms repeat gap，完成首遍后丢失旧 focus|按输入 playing owner 生成 stop；AudioMock 验证进入 gap、暂停、结束无 owner，连续同资产用 handoff|未测物理静音与接缝|
|R02 GF-P07/G02|T→N 中 NEXT_ANCHOR 改纯 T，旧代码先 prepare 再 stop|先决定切换，原 token stop 先于新 load，不发旧 gap 事件|异步硬件命令串行待测|
|R03 GF-R03/A02|首个 T 的 contextRanges 覆盖整段，逐块复核时错误缩短上下文上限|以原组末尾统一校验，重算 F-A 摘要后首次 [0,1) 证据有效|上下文结构检查不替代人工语义审校|
|R04 GF-G02/N02|T 完成前撤去 N 资源，先解析旧义务抛错|待取消步骤不解析；确有缺失时原子保留 F=1、账本及 resumeAt，补齐后继续 N；新计划失败可取消并恢复旧计划|窗口提供者仍需显式补齐|
|R05 GF-G03/A02|无 started 或 2s 媒体仅 1ms 墙钟，旧逻辑只检查正值|确认证据起点、连续性、逐次和累计墙钟，覆盖变速重基、偏移错误、累计误差；内存宿主拒绝后停播并要求恢复|2ms + 5% 是工程初值，未测浏览器|
|R06 GF-G06|同设备两个旅程首条序号均为 1，旧索引作用域过窄|ADR-012 联合键；验证跨设备、跨旅程、重复与意图冲突；payload 保存意图、版本和引用|无远端交换或自动合并|
|R07 GF-N01|倒排 context 字段被普通序列化判为不同|canonical 按对象键排序，数组保序；验证策略、切片、上下文、回放记录|仅 JSON 领域值|
|R08 GF-G04/N11|sequence=NaN 绕过旧检查，裸 checkpoint 缺证据|Session v2 双向校验；覆盖未知版本、错误水位、focus、证据缺失和篡改；并发同 revision 仅一次提交，500ms 恢复后 seek 并续证|内存重放需原始窗口；无真实崩溃测试|
|R09 GF-G04/N02|playing 直接 restore 换 run 后旧媒体未停|原 owner 收到 stop，恢复 paused，无自动播放|旧进程硬件停止仍需宿主保障|

## 接口及验证范围

[ADR-012](../adr/0012-session.md) 取代 ADR-011 的会话默认。contracts/src/session.ts 定义 SessionScheduler、SessionStore、SessionTransaction、校验和比较。core/src/engine.ts 负责证据、下一义务和所有权。application/src/memory.ts 的 prepareTransaction 生成写集，MemorySessionStore 按当前已提交事实重新计算并核对完整事务，MemoryJourney.replay 从合法起点重算每一行。结构校验独立使用不能证明播放事实。历史保存完整会话用于核对，长时间采证的存储量及压缩策略待验证。旧裸检查点不能直接加载。详见 [数据契约 §6](../DATA_CONTRACTS.md) 和 [运行时 §6](../RUNTIME_SPECIFICATION.md)。

执行 npm run lint、npm run typecheck、npm test -- --maxWorkers=1、npm run build、git diff --check 均通过。最终代码测试 2.65s。构建仅覆盖既有 Web 探针。原始夹具为仓库 F-A 变体，媒体均为虚拟元数据。真实音频、真实 gap 计时、浏览器采证、异步适配器、IndexedDB、跨标签租约、完整产品验收 NOT RUN。P1 嵌套执行及临时精听仍预留。

## T37 同机对照

依次执行以下命令，修复前后各一轮。脚本未改，Node 输出实验性 transform-types 提示。

```sh
nice -n 12 node --experimental-transform-types --max-old-space-size=192 scripts/bench-engine.mjs 10000
nice -n 12 node --experimental-transform-types --max-old-space-size=192 scripts/bench-engine.mjs 100000
```

|规模与窗口|P95 ms 前→后|max ms 前→后|RSS bytes 前→后|heapUsed bytes 前→后|最大 load 前→后|
|---|---|---|---|---|---|
|10k 冷|3.288→3.659|17.586→5.965|100564992→100106240|14141544→14209400|1→1|
|10k 热|2.272→2.370|2.790→2.583|97976320→99319808|14459248→14568160|1→1|
|100k 冷|4.217→4.356|9.763→10.154|105906176→106102784|14347968→14409584|1→1|
|100k 热|2.262→2.594|2.525→3.543|99188736→100188160|14579040→14755208|1→1|

常驻目录，每章 100 锚点，头、中、尾各 30 次 NOW 逐句转章节，每步和周期各 100 遍。冷重建窗口，热复用；进程内采样最大值。四组 P95 均有所增加，仍低于候选 100ms。100k 热窗口另一次中间复测 P95 2.889ms、RSS 109117440 bytes，存在运行间波动。仅测逻辑重排，不含完整历史、存储、真实媒体、系统冷启动或连续整书播放。未据单轮结果判定长期内存趋势。
