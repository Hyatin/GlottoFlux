## 2027-01-01 · II-3-R 独立评审修复与 II-3-V 场景验收（可执行范围完成，含 NOT RUN）

- 修复：A-R01 规范化恢复/生命周期覆盖保存；A-R02 媒体时间不再乘倍速；A-R03 OPFS 接收者绑定（真实 OPFS 验证）、回退诊断/配额/staging；A-R04 不可变新资产版本原子替换/旧版保留；A-R05 runtime/generation/MediaRange 边界 watchdog/100 切换；A-R06 零时长字幕拒绝与信任分离；A-R07 分页/搜索/跳转/100k O(n log n) 与 O(log n) 索引。
- 验证：lint/typecheck、29 文件 380 项测试、build、diff check、probe、browser smoke、`test:audio-v`（11 项）、`test:audio`（15 项）；此前 `test:text`/`test:text-perf`/`test:services`/`test:account` 保持通过（本轮最终修改主要限于音频领域与工作区）。
- NOT RUN/PARTIAL：1M/3M/5M/10M 文本浏览器全链路；>256MiB 音频实测；100 章 UI；1000 对齐 UI；损坏备份并发；睡眠真实分钟到期；30 分钟真实时间耐久；场景 B/D/E/F/G 完整连续脚本；物理听感。证据见 PHASE_II_3_R / PHASE_II_3_V。
# Phase II 工程进度记录

起点 `e49e7e3cd9964725d5e31c0455820fc14b137d3d`，分支 `phase-ii/content-and-direct-services`。

## 2026-12-31 · II-2-R 评审修复与 Phase II-3 原声音频（完成可执行范围，存在 NOT RUN 项）

- 已完成：T-R01 不可变来源/跨度映射；T-R02 双语切分合并统一领域操作与对齐重映射；T-R03 备份完整校验与原子导入（基线 Chromium 复现损坏备份成功→修复拒绝）；T-R04 source/content/structure 身份重算与忽略语义；T-R05 对齐分页/检索/句子窗口；II-3.0–3.4 音频来源/导入/OPFS-IDB 流式存储/播放/字幕/关联/隐私与 15 项 Chromium 音频验收。
- 验证：lint/typecheck、全量测试 28 文件 373 项、build、diff check、`direct-probe --self-test`、`test:browser -- smoke`、`test:account`、`test:services`、`test:text`（32 项）、`test:text-perf`、`test:audio`（15 项，9 张截图）。
- 未运行/部分：1M–10M 浏览器文本全链路、100/1000 对齐浏览器 UI、备份并发/中止注入、>256MiB 音频浏览器导入、30 分钟真实时间耐久、物理听感、真实 ASR/翻译/TTS；OPFS 本轮 headless 回退 IDB Blob。详见 PHASE_II_2_R / PHASE_II_3。
## 2026-12-31 · II-1C-R 独立评审修复与 Phase II-2 文本导入里程碑（完成，停止等待独立评审）

- 当前阶段：C-R01–C-R04 独立评审修复与 Phase II-2 本地文本导入/内容工作区交付完成；未进入 II-3、Phase III，未合并 main、未部署、未调用真实付费/外部 AI 服务。
- 基准：`0f550516ed2eba10f02fdf3ee3b421d126f99d2a`
- 提交：
  - `c4c893b` Fix Phase II-1C review findings C-R01 to C-R04（Phase II-1C-R）
  - Phase II-2 代码/测试/脚本/证据/文档提交见 Git 历史与最终报告。
- 已完成：
  - **II-1C-R**：C-R01 预算账本指纹/原始估算绑定与恢复/并发/不确定/释放/冲突不重发；C-R02 任务生命周期前置、凭据/排队/退避/传输/解析/提交取消与清理及跨标签本地模式/凭据删除/账户登出 Chromium 回归；C-R03 128 位请求身份指纹、权限重检缓存、有界淘汰、用户隔离与冲突；C-R04 estimated/reserved/confirmed/estimated_only/uncertain/released 费用分离、可信回执/显式计量、发送后不确定有界持有与显式核对、付费无供应商幂等禁自动重试。证据 `docs/evidence/PHASE_II_1C_R.md`、ADR-028。
  - **II-2.0–2.5**：纯文本领域（编码/清理/章节/本地切句/双语结构对齐与人工修正/安全 EPUB/内容哈希）；本地 per-owner 分块 IndexedDB 原子导入、原始保留、微小阅读位置、备份/版本关联、账户删除清理；Web Worker 解析；`#texts` 浅蓝本地书库/导入预览/窗口化阅读/高级编辑与对齐；首页/书库入口、明暗/中英/移动/键盘、播放宿主单实例兼容。
  - **验证**：lint、typecheck、`npm test -- --maxWorkers=1`（26 文件 352 项）、build、diff check、direct-probe self-test、`test:browser -- smoke`、`test:account`、`test:services`、新 `test:text`（32 项 PASS、11 张截图、隐私零泄漏、quota 原子回滚、账户/游客隔离、原 `.gflux` 播放连续）、新 `test:text-perf`（100k/1M/5M/10M 中文字符、英文 1M、大量短章、单超长章，资源守卫未触发）。
- 现有阻塞/未完成：免费客户端直连 P0 仍 BLOCKED；真实外部/付费 AI、真实翻译/TTS/ASR、完整音频导入、社区分享、离线冷刷新应用壳、10M 字符浏览器完整 IDB/阅读 NOT RUN；均不得以模拟结果标记 PASS。
- 下一项具体操作：等待所有者与独立架构评审验收 II-1C-R 与 II-2；不得自行进入 II-3 或 Phase III。

## 2026-12-31 · II-1C 与 II-1B 评审修复里程碑（完成，停止等待独立评审）

- 当前阶段：B-R01–B-R06 修复与 Phase II-1C 真实服务接入/统一执行体系可执行范围交付完成；未进入 II-2、II-3、Phase III，未部署、未调用真实外部/付费供应商、未合并 main。
- 基准提交：`17aa0692d4c807c7e8b130c56a933ed647be5929`
- 提交：本轮代码/测试/脚本/证据/文档提交见 Git 历史与最终报告；分支 `phase-ii/content-and-direct-services`。
- 已完成：
  - **B-R01**：连接测试协议级校验（HTML/空 JSON/空模型/缺失模型/业务错误/401 不判可用），`ServiceTestChecks` 分项持久化。
  - **B-R02**：每请求/重试/发送前实时运行时检查（本地模式、撤销、禁用、凭据删除、身份/登出、取消、版本变化）；Web 跨标签页非涉密元数据与凭据存在镜像。
  - **B-R03**：`Retry-After` 秒/HTTP-date、`maxRetryWaitMs`、共享 `RateLimitStore`、429/5xx/网络错误有界重试、取消。
  - **B-R04**：导入预览与安全合并，永不关闭 `localOnly`、不导入凭据、远端默认禁用、不静默删除/覆盖。
  - **B-R05**：共享凭据保护、独立凭据/显式解除/孤立清理/会话清除、登出清会话、账户删除清账户隔离存储；保留已生成内容。
  - **B-R06**：`saveServiceCenter` 期望 revision CAS；两标签页冲突提示不覆盖、重试合并；服务中心只读标签页可用。
  - **II-1C.1**：统一服务执行器（授权/同意/付费/未知费用/预算/凭据/并发/取消/幂等/限流/重试/响应校验/结算/脱敏）；核心保持独立。
  - **II-1C.2**：真实 Chromium 原生探测（Translator 未定义 BLOCKED、SpeechSynthesis 0 voices、SpeechRecognition remote/unknown）；不自动下载/启动/回退。
  - **II-1C.3**：隔离本地 HTTP 协议矩阵（OpenAI 兼容/DeepSeek/MiMo/本地模型/自定义/LibreTranslate/MyMemory 模拟）；明确模拟供应商边界。
  - **II-1C.4/5**：AI 服务试验区（翻译/对比/复制/清除/取消/重试/费用/试听/短音频 ASR）、凭据管理、普通/高级视图、浅蓝/暗色/英文/移动；试听暂停故事且不改进度。
  - **验证**：lint、typecheck、`npm test -- --maxWorkers=1`（23 文件 311 项）、build、`git diff --check`、`node scripts/direct-probe.mjs --self-test`（SELF TEST PASS）、`npm run test:browser -- smoke` PASS、`npm run test:account` exit 0、`npm run test:services` PASS（57 项检查、16 张新截图、0 第三方请求、0 密钥泄漏）。
- 原始失败证据：基准 `17aa069` 上 `tests/review-fixes-4.test.ts` 4 项失败（`/tmp/gf-review4-before.log`）；详细修复与迭代见 `docs/evidence/PHASE_II_1C.md`。
- 现有阻塞/未完成：免费客户端直连 P0 仍 BLOCKED；真实外部免费/付费供应商、真实模型生成、真实浏览器 en↔zh 翻译、真实 TTS 听感/物理输出、真实 ASR 识别、MyMemory 长篇 D03–D07 均 NOT RUN/BLOCKED；浏览器原生执行待真实离线 API；持久凭据加密未实施；进入 II-2/II-3/Phase III 需所有者另行授权。
- 下一项具体操作：等待所有者与独立评审验收 II-1C；不得自行进入 II-2、II-3 或 Phase III。

## 2026-12-31 · II-1B 与第三轮评审修复里程碑（完成，停止等待独立评审）

- 当前阶段：R3-01–R3-04 修复与 Phase II-1B AI 服务中心交付完成；未进入 II-1C、II-2、Phase III 或部署。
- 基准提交：`bc0331c71adb4ff45402d34eaa3e5a44885a982e`
- 提交：
  - `5ccd04f` Fix third-round review findings R3-01 to R3-04
  - `51a598d` Implement Phase II-1B service center domain, adapters and credentials
  - `5f52623` Add AI Service Center web UI, local persistence and browser acceptance
  - 文档提交见 Git 历史。
- 已完成：
  - **R3-01**：付费/可能收费预算请求强制结构化 `operation {issuer,scope,sequence}`，否则 `OPERATION_IDENTITY_REQUIRED`；免费旧接口保留兼容；129 笔付费结构化重放拒绝。
  - **R3-02**：最终同步核验移到调用者真实发送位置（所有 await/微任务后），覆盖授权有效期/撤销/取消/本地/禁用/身份版本/范围/限流；嵌套微任务复现通过。
  - **R3-03**：预占后最终核验失败释放一次（handle 优先/`releaseBudget`），abort 零发送；已发送失败不释放；禁止重复预占/错误释放。
  - **R3-04**：`quotaUncertain`/`quotaUncertainSegments`/`reconciledMinor` 保留与快照校验；默认阻塞自动恢复；确定免费无配额自动恢复；有限免费额度保守计量或显式核对；付费需用户确认+费用对账。
  - **II-1B 领域/契约**：扩展 `AiServiceProfile` 可选生命周期字段；新增 `ServiceCenterState`、`ServiceHealth`、`ServiceError`、导出白名单、能力独立请求/结果与 `ServiceAdapter` 端口。
  - **II-1B 应用**：版本化服务 CRUD、复制（不复制凭据）、禁用/默认/模型/健康单条有界、删除影响与无静默替换、任务绑定捕获、导入禁用远端、本地测试/MyMemory 受限/浏览器原生检测/OpenAI 兼容/自定义 Endpoint/LibreTranslate 自托管适配器、错误标准化与费用估算、本机凭据 vault/redact。
  - **II-1B Web UI**：独立 `#services` AI 服务中心导航；添加/编辑/复制/删除/启停/默认/能力与来源筛选/模型/Endpoint/费用额度/凭据/高级参数/测试连接/本地模式/导出导入；浅深主题、中英文、移动适配；全局播放宿主保持单实例。
  - **验证**：`npm run lint`、`typecheck`、`npm test -- --maxWorkers=1`（21 文件 274 项：原 252 项保留，其中 1 项付费预算旧断言按 R3-01 明确修订；新增 R3 9 项 + 服务中心 13 项）、`npm run build`（player JS 281.97 kB/gzip 91.97 kB）、`git diff --check`、`node scripts/direct-probe.mjs --self-test` SELF TEST PASS、`npm run test:browser -- smoke` PASS、`npm run test:services` PASS（Chromium 156.0.8078.159，10 张截图，F-B 播放中 3 次进出服务中心，单 mount/controller，零第三方请求，零凭据泄漏）。
- 原始失败证据：基准 `bc0331c` 运行 `tests/review-fixes-3.test.ts` 4 项全部失败（`/tmp/gf-review3-before.log`）；首次浏览器验收与服务中心单元测试失败及修复见 `docs/evidence/PHASE_II_1B.md`。
- 现有阻塞/未完成：真实付费/公共供应商接入与密钥实测、浏览器原生翻译执行、D07 完整任务链路、账户切换浏览器 E2E、凭据加密评估、长篇免费直连仍 BLOCKED；这些留待 II-1C 及所有者授权。
- 下一项具体操作：等待项目所有者与独立架构评审验收 II-1B；不得自行进入 II-1C/II-2/Phase III。
