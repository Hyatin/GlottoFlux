# ADR-035 · 双语翻译领域、术语表与本地优先翻译工作区

- 状态：已接受（Phase II-5.0–5.4 实现依据；真实外部供应商外发授权仍为零）
- 关联：[ADR-019](0019-client-first.md)、[ADR-026](0026-ai-service-center.md)、[ADR-027](0027-unified-service-executor.md)、[ADR-028](0028-executor-idempotency-and-cost.md)、[ADR-033](0033-original-audio-asr-transcription.md)、[ADR-034](0034-bounded-media-extraction-and-asr-transaction.md)
- 证据：`docs/PHASE_II_5_SPECIFICATION.md`、`docs/evidence/phase-ii-5/`

## 决策

1. **翻译域与播放核心隔离**：`packages/contracts/src/translation.ts` 与 `packages/application/src/translation.ts` 只含纯领域逻辑；不依赖网络、翻译 API、模型或 IndexedDB。播放核心与故事游标不读取翻译模块。
2. **分层而非覆盖**：保留 `original_text` / `corrected_transcript` 源层；目标层严格区分 `imported_translation` / `machine_translation` / `user_corrected_translation` / `user_confirmed_translation`。原文永不因翻译变化；学习目标全文、母语全文、简化、摘要、解释、原始 ASR、校订转写与未来 TTS 输入均为独立表示。本轮仅生成全文译文，不生成摘要/解释/TTS。
3. **复用统一服务基础设施**：翻译继续使用 `ServiceProfile`、`ServiceCenter`、`ServiceExecutor`、`BudgetLedger`、`RateLimitStore`、`ProcessingWindow`/`ProcessingArtifact`、预算与费用状态模型；新增回环 `glottoflux-local-translation` 协议适配器（`POST /health`、`POST /translate`，结构化/纯文本模式）与 chat-like 适配器的结构化 JSON 批量翻译分支。
4. **客户端自治与数据流隔离**：原文、译文、术语表、上下文、转写与媒体只保存在本机按 owner 隔离的 IndexedDB；账户 API 不自动接收私人正文。服务配置和凭据仍由本机服务中心管理；发送内容、付费、发布为三个独立授权。
5. **本轮外发授权为零**：真实外部翻译服务调用、真实用户密钥读取、订阅额度消耗全部禁止。允许真实本地运行时探测、浏览器原生检测、回环隔离模拟 HTTP 提供者与导入已有译文。没有可用真实本地翻译运行时/模型时诚实标记 BLOCKED，不用预写译文或字典伪装真实模型结果。
6. **有界任务与原子提交**：按服务字符/请求体/token 限制、章节/段落边界和并发上限分批；绝不为每句发一次网络请求，也不整本无差别提交。`translation-store.ts` 在单个 IndexedDB 读写事务内完成批次状态、目标片段、文档元数据与 scoped cache 的原子提交；局部编辑只写变更片段与紧凑 undo，不复制全书。
7. **术语表与上下文**：全局/本书术语表，本书优先；状态 `forced/preferred/candidate/pending/disabled`；用户确认/强制术语不被 AI 覆盖。上下文模式受 `maxContextChars` 限制，绝不注入未来内容；复用键包含源身份/哈希/版本、语言对、服务/模型/参数/prompt 版本、上下文标识、实际相关术语指纹、策略与源修订范围。术语变化只使实际命中的片段过期/待复核，不覆盖已确认/人工译文。
8. **保护与候选**：人工编辑和用户确认片段为保护层；自动批量结果不写 undo；候选对比不覆盖当前文档，只有显式接受才替换未保护片段；过期候选（sourceHash 不匹配）与受保护冲突显式失败。
9. **懒加载与播放宿主**：ASR 工作区、文本工作区（含原文对齐辅助）、翻译工作区、AI 服务中心、监听/账户等按需动态加载；压缩媒体提取 (`asr-audio`) 独立分块。异步加载不得重建正在播放的 Controller，保持单一 AudioContext 宿主。
10. **真实本地翻译结论**：本机探测无 LibreTranslate/Argos/Transformers/本地翻译模型可用（`real-local-translation-probe.txt`），本轮不下载额外大模型；真实本地翻译状态为 **BLOCKED**，协议与工作区由明确标注 `[MOCK]`/`mock:true` 的回环隔离模拟器验证。真实外部免费/收费直连仍为后续 D03–D07 门禁，不在本轮 PASS 范围。
