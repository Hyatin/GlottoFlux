# Phase II-5 翻译架构与规格（II-5.0–5.4）

> 本轮真实外部发送授权为零。真实外部收费/免费翻译供应商、用户真实密钥、模型订阅额度均未调用。隔离回环模拟器的输出仅验证协议/事务/工作区/性能，不代表真实翻译质量。

## 1. 数据模型与分层（II-5.0）

契约位于 `packages/contracts/src/translation.ts`，纯领域实现在 `packages/application/src/translation.ts`。

| 层/类型 | 说明 | 是否可被翻译覆盖 |
| --- | --- | --- |
| `original_text` | 导入原文/文本库章节 | 否，原文永不改写 |
| `corrected_transcript` | 校订转写（`TranscriptDocument`） | 否，源转写不被翻译修改 |
| `imported_translation` | 用户导入已有译文 | 不被自动机器结果静默覆盖 |
| `machine_translation` | 服务返回的机器译文 | 未保护片段可被重试/候选替换 |
| `user_corrected_translation` | 人工编辑 | 保护，仅提示复核 |
| `user_confirmed_translation` | 用户确认 | 保护，仅提示复核 |

- 独立保留：源全文、目标学习全文、母语全文、母语简化、母语摘要、母语解释、原始 ASR、校订转写、未来 TTS 输入。本轮只生产全文译文（不生成摘要/解释/TTS）。
- 语言角色通过 `TranslationLanguageRole` 表达，不硬编码方向；主流程支持 zh→en、en→zh 及任意配置语言对。
- `TranslationSourceSegment` 携带 `bookId/chapterId/chapterIndex/paragraphIndex/sentenceIndex/ordinal/sourceKind/sourceText/sourceHash/sourceRevision/charCount/tokenEstimate/startOffset/endOffset/paragraphKey/transcriptSegmentId`；ID 包含 bookId，避免跨书碰撞。
- `TranslationDocument` 带 `originalTextUnchanged: true`、revision、紧凑 undo（≤20 条且 ≤512KiB），不含整本快照。
- 复用已有基础设施：统一服务 profile/executor/budget/rate-limit、`ServiceCapabilityRequest/Result` 翻译结构扩展（`segments/mode/promptVersion/glossaryVersion/contextId/parameters`）、IndexedDB 隔离 owner 存储（`GlottoFlux.translation.<owner>`）。

## 2. 统一翻译任务生命周期（II-5.1）

规划器：`planTranslationTask` / `createTranslationTask`。

- 选择：整本、当前章节、章节列表、段落、句子、章节内字符范围、`missing_only`、`failed_only`；意图含 `translate`、强制重译、候选对比、复用既有、失败重试。
- 有界分批：`maxSegmentsPerBatch ≤200`、`maxCharsPerBatch ≤10000`、`maxEstimatedTokensPerBatch ≤8000`、`maxRequestBodyBytes ≤1MiB`、`maxConcurrency ≤8`（运行时本轮单批串行）；遵守章节边界（hard/soft）、自然段、句子边界、provider 单片段限制（超限生成显式失败批次 `SEGMENT_EXCEEDS_PROVIDER_LIMIT`）；纯文本模式强制每批 1 段。
- 计划结果携带批次 items（稳定 segmentId、context、相关术语、glossaryFingerprint、reuseKey、估算字符/token/字节）、复用片段、受保护跳过列表、费用摘要与状态。
- 状态机：`queued → processing → complete`，以及 `paused / waiting_external / waiting_authorization / waiting_budget / waiting_review / partially_complete / failed / cancelled`。
- 响应验证：`validateTranslationBatchResult` 检查结构、缺失/重复/未知 ID、空白、HTML、截断（truncated/`finish_reason=length`）、拒答、解释文本、异常长度、明显目标语言不符；乱序响应按稳定 ID 重映射；允许不同源句得到相同译文（不再沿用旧“同目标非法”规则）。
- 执行：`apps/web/src/translation-runner.ts` + `translation-store.ts`；claim CAS 防多标签页重复执行；每批完成时在单事务内原子写入任务、译文片段、文档元数据与 scoped cache；恢复时 `repairTranslationTasks` 将中断的 processing 批次重置为 pending，不重复已完成批次。
- 失败分类：授权/本机模式→`waiting_authorization`；预算/费用身份→`waiting_budget`；限流/超时/网络/5xx→`waiting_external`（记录 waitReason，如 `HTTP_429`）；校验失败/永久错误→批次 failed，并仅将无译文的未保护片段标记 failed，保留旧可用译文。

## 3. 术语表与上下文（II-5.2）

- 术语表：全局 + 本书（本书优先），字段 `source/target/category(variants)/status/userConfirmed/notes`；类别扩展为 `person/place/organization/item/term/title/fixed_expression/custom`；状态 `forced/preferred/candidate/pending/disabled`。
- 用户确认或 forced 术语受保护（`CONFIRMED_TERM_PROTECTED`），AI 候选不能覆盖；本书 disabled 术语压过全局同键术语；支持增/改（同源同类别 upsert）/停用/删除/导入导出 JSON。
- 上下文策略：`none / previous_sentences / current_paragraph / previous_paragraph / chapter_background / user_allowed_terms`；最大上下文字符 0–4000；只注入当前句实际命中的术语；`exposeFuture:false` 强制不返回未来内容。
- 复用键：`tsr-<hash>` 包含源片段 ID/类型/哈希/修订、整体源修订、源/目标语言、服务 ID/版本/provider/model/版本/连接/环境、prompt/params 版本、策略、contextId、相关术语指纹。规划器对 10 万片段使用索引化上下文构建，避免 O(N²)。
- 术语表变更：`invalidateTranslationSegmentsForGlossary` 只标记包含变更表面的片段：未保护→`stale`+needsReview；已确认/人工→仅 needsReview，不改写文本。工作区只写入受影响片段。

## 4. 双语工作区（II-5.3）

入口：本地文本工作区书籍卡片/阅读器「双语翻译」与语音识别校订转写的「翻译校订转写（双语工作区）」，懒加载 chunk `translation-workspace`。

流程：语言对/服务/范围/上下文/术语表 → 预览（片段数、批次、字符、估算 token、费用状态、数据流向）→ 同意数据流（收费/未知费用另勾选费用授权）→ 开始 → 进度（暂停/恢复/取消/重试失败/切换未完成批次服务）→ 双语视图（上下/左右/仅译文/原文完整+译文/按需）→ 点击句子查看关系与来源 → 人工编辑/确认/待复核/恢复原始机器译文 → 重译单句/段落 → 术语表影响标记 → 候选对比（保留旧译/仅对比/拒绝/接受未保护片段）→ 撤销本地编辑 → 导入已有双语 TXT / 结构化备份 → 导出 UTF-8 双语 TXT（缺失显式【未翻译】）。界面不向普通用户显示内部 ID；高级批处理设置默认折叠。

- 编辑使用文档 revision CAS：两标签页冲突返回 `TRANSLATION_DOCUMENT_CONFLICT` 并重载，不静默覆盖。
- 自动批量结果不写 undo；人工编辑/确认/候选接受写紧凑 undo。
- 未完成批次切换服务保留已完成批次的原服务版本/结果，仅重新键控 pending 批次。

## 5. 服务适配器与协议（II-5.4）

1. `createLocalTranslationServiceAdapter`（provider `glottoflux-local-translation`，local/loopback）：
   - 配置校验仅允许回环 http 端点；健康检查 `GET /health` 验证 `ok:true` 且 capabilities 含 `translation`。
   - 执行 `POST /translate`：结构化模式发送稳定 `segments:[{id,text,context,glossary}]`，解析 `segments/translations` 行（校验字符串 id/text）；纯文本模式发送 `text`，接收 `text/translation/translatedText`；支持 `truncated/finishReason/usage/requestId`；拒绝 HTML/非 JSON/空译文/HTTP 200 业务失败。
2. Chat-like 适配器新增结构化翻译分支：向 OpenAI 兼容/自定义端点发送仅 JSON 输出指令，解析 `choices[0].message.content`（容忍代码围栏）或 `text` 中的 `{"segments":[...]}`；其他失败映射到统一执行器错误。
3. 隔离模拟服务 `scripts/translation-mock-server.mjs`：仅绑定 127.0.0.1；确定性输出明确带 `[MOCK]`/【模拟译文】及 `mock:true,testOnly:true`；支持路径场景 `/s/<scenario>/...`、body `params.scenario` 与管理控制 `/__control`、`/__state`、`/__reset`；覆盖结构化/纯文本/乱序/缺失/重复 ID/未知 ID/空白/HTML/非法 JSON/HTTP 200 业务失败/429 Retry-After/超时/断开中断/拒答/解释/错误语言/截断/异常长度/同译文/chat 401/409/429/非法 JSON。
4. 统一执行器保护：远端连接要求 explicitConsent、localOnly 阻断、付费/未知费用需 paidAuthorized 且缺少显式操作身份时显式等待 `OPERATION_IDENTITY_REQUIRED`，凭据解析/撤销校验，发送前再次运行时检查（跨标签页 local-only/版本/凭据撤销可即时生效）。

## 6. 费用、持久化与隐私边界

- 费用状态：`free / estimated / reserved / confirmed / estimated_only / uncertain / released`；未知或仅估算绝不显示为免费（UI 使用「费用未知（不会显示为免费）」等显式文案）。
- 用户 API 费用与平台计费独立；本轮不提供任何平台付费调用；未知费用服务在无操作身份时不会到达 transport（浏览器验收 `callsUnchanged=true`）。
- 持久化：owner 分区 `GlottoFlux.translation.<owner>` stores `tasks/documents/segments/undo/glossaries/candidates/cache`；已生成片段按 `docId` 索引；undo 限于紧凑条目；缓存键仅 scoped reuse key；清空/账户删除可按 owner 清除；不向账户 API 自动上传私人正文。
- 本轮外发授权为零的验收：所有真实 Chromium 流程仅连接 127.0.0.1 静态服务/回环模拟器/本机 whisper.cpp；无真实外部请求。

## 7. 非目标与后续门禁

- 不进入批量 TTS、社区后台、平台商业化、Phase III、公网部署、II-6 正式开工。
- 不实现真实外部翻译供应商直连调用（仍属 D03–D07 门禁）。
- 真实本地翻译运行时/模型本轮不存在 → BLOCKED（不下载额外大模型，不伪造真实翻译）。
