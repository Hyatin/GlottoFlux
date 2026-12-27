# ADR-010 — I-A 契约实现细化

日期：2026-12-27。状态：BASELINE implementation detail，未改变已确认产品原则。

## 决策

- 领域契约 schema v1 使用 TS discriminated unions + 手写 runtime validators，类型及验证错误码独立于 Web/AI/数据库。严格拒绝未知字段、未知 schema；通过校验的值是脱离输入的快照且只读类型，不宣称运行时深冻结。生产迁移需另设计。
- 保留原文 SourceDocument、SourceLocator（Unicode code point / EPUB resource）、TextSpan（独立文本坐标映射到源锚点范围）。多个 span 可映射同一锚点，多锚点亦可合成一个 span；角色和覆盖语义独立。
- ContentManifest 是小型 fixture/交换格式，非生产中整书内存对象。ChapterIndexPage、ChapterManifest、ContentRepository 分页窗口从第一天定义；fixture 内存仓库只用于测试，真实按章存储及资源索引由 I-B/C 实现。章分页 fixture 条目引用已验证的完整 fixture，不冒充独立章文件。
- Policy v1 是一层粒度+自由步骤+双重重复，StrategyNode 提前保留 partition/sequence/repeat/play/gap 结构。当前验证仅结构、深度/节点限制；嵌套执行、父子范围、主步骤真实完成、多层防推进验证由 I-B/I-E 实现。禁止仅凭树形类型宣称已支持嵌套播放。
- checkpoint 形状校验、primary selection、token/writerFence、OperationEnvelope、OperationPayload、OutboxPort/SyncPort、IdFactory 与单写者接口明确；真正的 CAS 原子性、单写者、事件证据和 story ledger 更新仍未实现。同步暂无网络行为，LocalOnlySync 不 ack。
- F-A 变体原文由本项目编写，目标译文和辅助为原创示例；文本 hash、manifest hash 由 adapter 校验；mediaDigest 对应生成脚本本地确定性静音 WAV 字节，fixture 标为 virtual_only，不提供可播放语音 Blob，不作为真实对齐。真实媒体探针是独立短校准信号。
- npm workspaces、Node 24、TS strict、React/Vite、Vitest、Playwright，锁文件为依赖来源，经 x86_64 实际验证。ARM64 实际安装/运行待 Pi 验证；不安装全局包或改变现有服务。

## 代价和待办

手写验证需随 schema 演进测试，不能把类型断言当运行时校验。I-A validator 对全量 fixture 的遍历不用于生产整书读取。完整业务不变量（锚点 ledger 连续、事件去重、事务恢复、媒体证据真实性、跨多资产和跨语言切换）由 I-B/C/D 在真实运行中验证。源文真实性/辅助无剧透除结构上下文外仍需人工审校。本次不发布软件版本。
