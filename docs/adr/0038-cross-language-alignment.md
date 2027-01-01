# ADR-038 · 已有双语/多语言版本的本地跨语言对齐

- 状态：已接受（Phase II-5A）
- 关联：ADR-019、ADR-029、ADR-035
- 规范/证据：`docs/evidence/phase-ii-5/ALIGNMENT_ARCHITECTURE_AND_ALGORITHM.md`、`alignment-regression/`

## 决策
1. 领域契约 `packages/contracts/src/cross-language-alignment.ts` 明确 Work/Edition/SemanticAnchor/AlignmentRevision/AlignmentGroup/AlignmentEvidence/ReviewState/Task；对齐修订只存锚点/哈希/元数据，不复制全文，不改写两个原始版本。
2. 本地确定性 L0–L3 引擎：L0 结构解析（语言无关章节/卷/前后置结构标记）；L1 章节候选匹配（强结构唯一匹配 + 带状序列 DP，允许章节重排、缺失与单侧章节）；L2 语言无关句子特征（长度单位、数字/日期、共享标记、标点/引号、段落边界）；L3 带状 DP 支持 1:1/1:2/2:1/2:2、单侧缺口与人工锚点分段局部重算，禁止全量 N×M 矩阵。L4/L5 仅定义接口，默认禁用且本轮不下载模型/不调用外部服务。
3. 自动候选只能产出 `structurally_aligned`/`inferred`/`needs_review`，绝不自动 `verified`/`user_confirmed`；仅 `user_confirmed`/`verified` 允许未来细粒度双语播放；数字分不是准确率；无人工真值的私人小说只报告结构覆盖率与候选分布。
4. `alignment-store.ts` 持久化 work/editions/当前 head/修订/任务（IndexedDB owner 分区），CAS revision 防两标签冲突，紧凑 undo、确认保护、合并/拆分/解除/撤销/局部重算、源版本变化标 stale；任务分章 yield 支持暂停/继续/取消。
5. 工作区 `alignment-workspace.tsx` 按需懒加载，延续浅蓝设计；提供章节树、手动关联、同步滚动、筛选/下一个待复核、确认所选范围影响提示、撤销、重载恢复、移动/明暗/中英与键盘可达；归属私人生命周期清理注册表。
