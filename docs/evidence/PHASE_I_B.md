# Phase I-B
I-B.1–3 GF-P01/C03/R02/A02 → plan.ts → plan.test.ts T01–05/22–25/38/57 子场景。首次错误将 unavailable 定位 A00，改为 A03 后 lint/typecheck/test (56)/build 通过。虚拟元数据。

I-B.3–5 GF-P03–07/P10/G01–05/N01 → engine.ts → engine.test.ts。首轮 64 项通过，补充随机和回调拒绝回归。T06–21/27/31–34/40/48–52/56/58–59 纯逻辑子集。四类间隔按任务分界选择，虚拟时间，不代表音频精度。

I-B.6 GF-N02/N11/G06 → application/memory.ts → memory.test.ts T31–33/40/45–46/53–55/60 模拟部分。68 tests、lint/typecheck/build 通过。故障后仅允许 stop 和新 run 恢复。模拟单 journey，内存进程内有效，无真实租约到期。

## 复验与追踪矩阵 · 2026-12-27

基线 0.2.0-baseline / c1cabae。所有者报告 I-A 树莓派复验完成，本轮未重测 I-A 浏览器探针。I-B 分组 04adde0、执行 30fd2f9、事务 ce8cacf，后续回归随本记录同一版本。无产品版本、发布或部署。

|需求|行为与位置|验收关联及证据|
|---|---|---|
|GF-C03/C06/P01/P02/G05|core/plan 分组、时长偏差、重排保护、导航|T01–05/18/25/37，plan、engine、bench-engine|
|GF-C01/C02/C07/R01–05/A01/A02|first、resolve、preview 严格角色、版本、范围与上下文；不接生成器|T22–25/38/47/57，fixtures、plan、engine；不同源语言是元数据变体|
|GF-P03–06/G01–03|compile 和 engine.prepare/advance、coverage，主步骤、重复、墙钟与分片|T06–09/27/48–50，contracts、engine；T09 VirtualClock 9500ms|
|GF-P07/P10/U04/U07|effective、group、navigation、reread，新旅程保留旧历史|T10–19/52/56/58–59，engine；T19 新旅程切换由宿主保存旧旅程和新起点事件|
|GF-N01/N02/G04/N11|reduce、token、MemoryJourney，错误不提交故事证据|T20–21/31–34/40/51/53–54/60，engine、memory；不兼容拒绝，未做迁移|
|GF-G06/N05/N09|dispatch 原子写入事件、水位、账本、操作、payload，replay 重算并核对历史|T45–46/55/60，memory、contracts；本地模拟，无网络 ACK|
|GF-P08/N07|有限树结构、抽象音频命令|T30 仅结构校验，T44 仅替换 voiceRef 的逻辑比较；嵌套执行及多真实适配器 NOT RUN|

表内测试文件均位于 tests/*.test.ts，性能脚本位于 scripts。F-A、F-A-phrase、F-A-unaligned 沿用 c1cabae 原始 JSON 的 manifestDigest、mediaDigest 和原速虚拟时间，不涉及语音合成。测试源码保存策略、输入、预期轨迹。固定种子 217，32 轮每轮至多 50 次随机变更或推进；种子 43，100 次播放暂停写入故障试验。事务测试还覆盖接管、过期 CAS、重复回调和篡改历史拒绝。

运行 npm run lint、npm run typecheck、npm test -- --maxWorkers=1、npm run build，均通过。5 个文件 74 项通过，原有 54 项保留，新增 18 项规划与执行测试、2 项内存事务测试。首次夹具定位失败见上。build 构建既有 Web 探针，核心由 TS 和 Vitest 检查。临时格式工具在 /tmp，不增加项目外部依赖。

## T37 · F-C

Raspberry Pi 5 Model B Rev 1.1，aarch64，Debian 13.8，Node 24.24.0。顺序执行以下命令，Node 提示 transform-types 为实验特性。

```sh
nice -n 12 node --experimental-transform-types --max-old-space-size=192 scripts/bench-engine.mjs 10000
nice -n 12 node --experimental-transform-types --max-old-space-size=192 scripts/bench-engine.mjs 100000
```

|锚点|窗口|P95 ms|max ms|RSS bytes|heapUsed bytes|最大 load 数|
|---:|---|---:|---:|---:|---:|---:|
|10000|冷|6.763|9.764|101253120|14243184|1|
|10000|热|2.194|2.467|99794944|14799656|1|
|100000|冷|7.138|9.755|101318656|14313800|1|
|100000|热|3.389|5.070|101842944|14574392|1|

各行 0、N/2、N−1 各 30 次，从同一位置逐句 NOW 转章节，步与周期各 100 次，单次仅一个 focus，无额外预取。常驻章目录，按需生成 100 锚点章节。冷包含重新创建章节元数据，热复用；均为已启动 Node 进程，非系统冷启动。记录 reducer 返回后的进程采样最大值，非系统峰值。另注入缺媒体与不可用边界。无整书遍历、真实字节校验、CAS、解码或 I/O 计时。仅所测逻辑符合候选 100ms 门槛。

## 架构与限制

- ADR-011 保留 I-A 严格 schema。只读 Book 由宿主预验证，跨章时提供相邻窗口或在缺章阻塞后补齐重试。每组预检按需扫描全部步骤，运行时只准备一个可信块。资源查找线性扫描，适用于小章，超大单章索引与非唯一重叠资源的全局最优组合仍待优化。
- Session 保存检查点及 attempt 序号、pending 水位、证据引用和版本。只有活动且连续的 progress 才计曝光。每次到达可信块末提交未推进后缀，跨语不复用媒体偏移。保留请求等整组结束，取消请求从 F 重规划。失效回调抛出 Block，由宿主丢弃；遇到断续需恢复确认点。elapsed 由宿主按活动时间显式发送。图书结束后仍执行旧义务。
- MemoryJourney 以单旅程同步调用模拟 CAS，命令只在提交后返回，失败只返回安全停止，必须新 run 恢复。历史按行保留，尚无压缩、真实多标签锁、租约超时、IndexedDB、真实进程崩溃及远端同步。序列化比较要求相同字段顺序。I-A PlaybackController 等浏览器端口尚未绑定。学习模型、临时复习和父级嵌套仅预留。
- T26 人工语言、T28–29/35–36 P1、T39/41–43 真机音频、UI 和完整安全验收 NOT RUN。仅验证 T48–49 等跨阶段用例的逻辑部分。未验证 F-B、真实音频连续性、物理停止、边界误差或听感。正式 Phase I 验收未通过门禁，等待评审。
