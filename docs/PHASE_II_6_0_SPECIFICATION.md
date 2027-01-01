# Phase II-6.0 渐进式内容生产与 TTS 架构规范（设计阶段，不实施批量 TTS）

> 本轮仅完成正式架构、ADR、领域接口、数据契约与后续研发计划。未调用任何 TTS 供应商、未下载模型、未实现批量 TTS、未建社区服务端、未部署。

## 1. 四条内容入口汇入统一模型
| 入口 | 路径 | 说明 |
| --- | --- | --- |
| A 单语文字 | 导入文字 → 切句 → 人工/授权翻译 → 合成对应语音 | 明确分层：原文/目标语全文/母语全文/简化/概括/讲解独立 |
| B 多语言已有版本 | 已有双语/多语版本 → 对齐（Phase II-5A）→ 对应语音；已有合法译文不重新机器翻译 | 复用 `AlignmentRevision` 与真实/人工确认关系 |
| C 原始音频 | 原声 → ASR → 校订转写 → 翻译 → 另一语言语音；保留用户原声 | 原声资产不可变，ASR 时间仅为推测时序 |
| D 混合导入 | 文字 + 已有译本 + 音频/字幕 → 对齐 → 仅补足缺失资产 | 按 `contentVersionId` / `semanticWindowId` 查缺补漏 |

各入口最终写入统一 `ProductionAssetRef`（角色见 `packages/contracts/src/progressive-production.ts`）与语义播放模型；播放器仅消费语义窗口与资产引用，不感知生产管线细节。

## 2. 渐进式制作
- 章节与语义窗口级生产；用户无需等待全书完成即可阅读/收听已完成部分；已完成部分立即开放，制作中可继续播放。
- 优先级：`user_explicit_request` > `playback_current_and_imminent_gap` > `next_chapter_prefetch_window` > `user_selected_scope` > `background_remaining`。跳章提升目标位置优先级。
- 支持按需/整本、暂停、取消、恢复、网络中断、额度不足、模型/服务切换、存储不足；后台任务受并发、内存、存储与预算上限约束。
- `ProductionJob` 状态：queued/processing/paused/waiting_network/waiting_quota/waiting_storage/waiting_authorization/partially_complete/complete/cancelled/failed。

## 3. 内容角色与失效规则
`PRODUCTION_INVALIDATION_RULES`（纯契约）：
- 修改播放器粒度、重复次数、语言顺序、播放间隔、播放速度：不失效任何翻译/TTS 资产。
- 修改译文：仅失效受影响范围的派生 TTS 音频及明确依赖；不失效原文、对齐与其他语言。
- 更换音色：仅失效对应 TTS 音频，不影响原文、翻译、对齐、语义进度。
- 模型切换：仅失效对应模型产生的派生资产。
- 源版本变化：失效源及派生（保留已确认保护与旧版本证据供恢复）。
- 概念上严格区分模型合成语速（`synthesisRate`）与播放器变速（`rate`），后者永不触发重新合成。

## 4. 资产所有权、隐私与未来社区
- 私人文本、音频、翻译、术语表、上下文与合成产物默认只存客户端；服务端维持既有轻量账户/偏好/进度/累计统计边界，不自动接收私人正文。
- 用户主动分享须独立发布授权、来源、权利许可、版本、撤回与审核；不得默认公开私人小说；本轮私人样本永不进入社区示例。
- 未来可分享对齐关系、术语表、播放策略或经许可不含正文的资源；社区服务端本轮不开发。

## 5. 接口与实现边界
- 契约：`packages/contracts/src/progressive-production.ts`（`ContentEntryPath`、`ProductionPriority`、`ContentAssetRole`、`ProductionAssetRef`、`ProductionInvalidationCause/RULES`、`ProgressiveWindow`、`ProductionJob`、`TtsProviderBoundary`、`ProgressiveSynthesisProvider`、授权边界常量）。
- 不新增 TTS 执行器实现；未来所有供应商必须复用统一 ServiceExecutor/授权/预算/凭据/实时校验边界，绝不以隐式默认调用。
- ADR：[ADR-036](adr/0036-progressive-production-tts.md)。

## 6. 后续研发计划（需单独授权）
1. II-6.1：生产资产账本与语义窗口计划器（客户端 IndexedDB、失效规则纯函数、不调用模型）。
2. II-6.2：浏览器原生语音/已授权本地 TTS 适配器探测（不下载模型、不读取真实密钥）。
3. II-6.3：渐进式生产调度器（优先级、并发/内存/存储/预算、恢复、暂停/取消/切换）。
4. II-6.4：双语/多语播放与缺失音轨渐进开放；与对齐可信状态集成（仅 user_confirmed/verified 开放细粒度双语播放）。
5. 社区/商业化/Phase III：独立所有者授权、ADR、权利与隐私审查，不能从本设计推导。
