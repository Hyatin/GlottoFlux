# 实施路线与阶段门禁

> I-D-R 所有者修订优先适用 [ADR-019](adr/0019-client-first.md)。下文永久事件、历史旅程、永久曝光、服务端内容重放与历史压缩要求仅适用于旧版。私人内容归客户端，账户仅同步轻量最新状态、主动保存设置与累计值。保留运行时真实证据校验。

> GF-PLAN · 0.2.0-baseline · 2026-12-27

按可证明的核心能力推进，不先堆 UI 或全书 TTS。每个里程碑保持可构建、可回滚；任何 PASS 必须有实际日志、版本、环境。Phase 0.2 快照为文档；当前 I-A 代码与局部证据见 [实施记录](evidence/PHASE_I_A.md)，无软件 release、无生产部署。

| 里程碑 | 交付物 | 进入下一阶段的证据 |
|---|---|---|
| Phase 0.2 | 纲领、需求、协议、数据/运行/架构/交互、ADR、验收、AGENTS、路线 | 文件互相一致、已确认目标保留、历史提案标明；评审所有者异议，记录待验证项 |
| I-A Contracts & Feasibility | 独立 npm workspace，TS strict，contracts/schema/验证，原创 F-A manifest，虚拟时钟基架，真实音频最小浏览器探针与环境记录 | T01–05 基础夹具/解析可验证（不提前标记完整功能 PASS）；身份、边界、角色/范围不混淆；可重现安装、lint/typecheck/test/build，依赖兼容与平台诊断 |
| I-B Core Engine | 分组 resolver、有限策略编译器和惰性 cursor、步骤/周期重复、速率/gap、ledger/reducer、切换、事务 mock、事件回放 | 纯逻辑 P0（T01–27、30–34、37–38、46及新增相关用例）实测并区分集成未跑项；随机策略、竞态/故障注入；已有资产生成调用为 0 |
| I-C Interactive Web | 响应式播放器、真实音频 adapter、IndexedDB、本地 single writer、完整 P0 用户控件、F-B 原创长文、多表示、真实黄金路径 | 所有 Phase I P0 用例真实适用层级通过；设置可编辑不只是预设，真实音频、进度、错误恢复/断点、I-C-A 账户顺序接力；I-A/B 不能冒充产品验收 |
| I-D Validation & Hardening | 10k/100k 合成规模探索、真实长文、设备能力矩阵、移动可达性、稳定性与隐私、诊断和复现记录 | 可说明限制和实际性能，不合格门槛不能靠改文案通过。准备内部可用候选，未经所有者批准不公开部署 |
| I-E P1 Core extensions | 多层粒度父复听、临时精听/回主线、命名场景预设；按使用价值拆分 | 对应 T28/29/35/36 和补充真机用例，主线不丢失 |
| II Content Pipeline | 用户 TXT/EPUB 导入、书结构和原文保留、翻译、双完整轨道生成、独立辅助生成、音频对齐/缓存与质检 | 合法性、事实忠实、无剧透、人工修正及成本/失败恢复证据；端到端书籍生成 |
| III Product Deployment & Sync | 书架、长篇真实、离线、锁屏、多设备离线分支合并、备份/安全、候选 Pi 部署 | 实际设备双端冲突验证；域名/端口/服务隔离，独立部署审批和回滚 |
| IV Learning | 词汇、复习、导出、统计、可选个性化 | 可用性、准确性和用户自主控制 |
| V Research | 竞品/论文复核、实验设计、研究伦理及实际研究 | 证据支持研究主张；不将架构创新等同专利新颖性或学习效率提高 |

## 下一份任务：I-A

1. 在树莓派独立仓库检查 git clean、Node/npm/ARM64、可用磁盘/内存；不修改现有服务。
2. 建立 package.json、workspace、tsconfig、lint/test、锁文件与 CI 最小模板；按官方版本/环境兼容性选择依赖。
3. 实现契约类型、运行时 schema validator、fixture loader、原创 F-A；包含多语言一对多/多对一、不可切分摘要、缺失边界与双全文。
4. 单元验证非空半开范围、稳定 anchor、轨道角色、版本/hash、非法 N/重复/速度/间隔、主推进选择；记录明确错误码。
5. 制作有限、独立的现实媒体探针与能力矩阵，初步验证 HTML audio seek/rate/pause，不能把探针当正式产品。未具备手机设备时标 NOT RUN。
6. 报告变更、命令、实际测试输出、风险、未完成项、提交；APIs/schema 偏离基线时先记录 ADR，不直接推进 I-B。

验收文档中的每个 P0 要求均须实现或在相应阶段通过；跨阶段用例不得提前标 PASS。不得在 I-A/I-B 宣称 Web 原型已完成。后续实施由所有者决定启动；本次文档提交不包含应用代码或自动部署。

## I-C-A · ADR-014

I-C-A 必须在 I-C 签收前完成规范、认证与数据库、本地隔离、远端恢复、界面与验收。I-D 验证保调、真机触摸、后台和锁屏、蓝牙控制、扬声器听感、音频边界衔接、Safari/Firefox/WebKit、数小时运行、历史增长压缩和大书分页。I-E 保留命名策略。

## I-D-R 所有者修订阶段

|实施范围|代码及门禁|
|---|---|
|0–1、5–6|共享受限契约、导入边界、服务端无内容启动和隐私标记检查|
|2–4、12–13|本地书库、包、四级关联和外部处理授权端口|
|7–11|前缀证据、显式主线覆盖、临时复听、累计值、确认水位和离线冲突|
|14–15|SQLite 与 IndexedDB 覆盖模型、旧库隔离迁移、失败重试|
|16|资源归因、真实渲染一小时、状态规模、平台复验和报告|

旧事件分页及压缩研究停止作为后续基础任务。进入 I-E 或 Phase II 需要新评审授权。参考 [专项证据](evidence/PHASE_I_D_R.md)。

## 多源内容优先级修订

按[ADR-025](adr/0025-source-assets.md)及[Phase II 多源基线](CONTENT_SOURCES.md)，原始音频与文本同为一级来源。无须原稿，不要求重新合成。旧版文本前提仅适用于 v1 已处理内容包。

## Phase II · 2026-12-31 路线修订

按[产品与交付基线](PHASE_II_BASELINE.md)第七节执行，先 II-0、II-1A。按[免费直连独立验收](DIRECT_SERVICES.md)判定 D01–D07。社区本期只定义资源与权限契约。正式试用以真实长篇闭环为前提。

## Phase II-1C · 真实服务接入与统一执行（2026-12-31）

按[ADR-027](adr/0027-unified-service-executor.md)与[规范](PHASE_II_1C_SPECIFICATION.md)完成 B-R01–B-R06 修复与 II-1C 可执行范围：统一服务执行器、严格协议健康检查、实时运行时守卫、Retry-After/共享限流、安全导入预览、凭据生命周期管理、配置 CAS、浏览器原生真实探测、模拟 HTTP 协议矩阵、AI 服务试验区与普通/高级 UX、真实 Chromium 验收。免费直连 P0 与真实外部/付费/模型生成仍独立 BLOCKED；未进入 II-2、II-3、Phase III，未部署或合并 main。证据见[PHASE_II_1C](evidence/PHASE_II_1C.md)。

## Phase II-2 · 文本导入与本地内容工作区（2026-12-31）

按[ADR-029](adr/0029-local-text-workspace.md)与[规范](PHASE_II_2_SPECIFICATION.md)完成 II-2.0–II-2.5 可执行范围：纯文本领域（编码/EPUB安全/章节/清理/本地切句/双语结构对齐/内容哈希）、本地分块 IndexedDB 原子导入与备份版本、Web Worker 解析、窗口化阅读与人工修订/对齐、`#texts` 本地书库界面及隐私/性能/真实 Chromium 验收。未实施完整音频导入、社区分享、真实 ASR/TTS/翻译、AI自动对齐或离线应用壳；未进入 II-3、Phase III；未调用真实外部/付费 AI 服务。证据见[PHASE_II_2](evidence/PHASE_II_2.md)，所有者人工手册见[OWNER_VALIDATION_II_2](OWNER_VALIDATION_II_2.md)。

## Phase II-5-R / II-5A / II-6.0 状态
- II-5-R：完成（TR-R01–TR-R07 修复、回归与证据；见 `docs/evidence/phase-ii-5/PHASE_II_5_R_FIX_REPORT.md`）。
- II-5A：完成（已有双语/多语言版本本地对齐引擎、存储、审校工作区、合成夹具与私人匿名验收；见 ADR-038 与 `ALIGNMENT_*` 证据）。
- II-6.0：仅完成架构设计/ADR-036/数据契约与后续计划（`docs/PHASE_II_6_0_SPECIFICATION.md`），不实施批量 TTS；II-6 实际开发与后续阶段需单独授权。
