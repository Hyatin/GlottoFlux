# Phase II-5 真实与模拟验收报告

> 所有翻译提供者调用均为隔离回环模拟器（`scripts/translation-mock-server.mjs`，明确 `mock:true`/`[MOCK]`）或本机 whisper.cpp（ASR 来源）；真实外部翻译外发为零，真实翻译质量 NOT RUN。真实本地翻译运行时/模型探测为 BLOCKED（`real-local-translation-probe.txt`）。

## 真实 Chromium 验收（PASS）

### 1. 双语翻译工作区完整流程 — `scripts/translation-accept.mjs`
证据：`translation-regression/results.json`、`translation-regression/01..11-*.jpg`（桌面 1440×1000、移动 390×844、双标签页冲突）。

- 通过既有 AI 服务中心 UI 添加 3 个回环本地翻译服务（A、B=同译文候选、rate_limit）。
- 中文 TXT 导入本机文本库 → 工作区预览（片段/批次/字符/token/费用/数据流）→ 同意 → 开始 → 5 段模拟译文持久化。
- 确认第 1 段 + 人工编辑第 2 段后强制重译：仅未保护片段请求提供者，确认/人工文本与图层保持。
- 添加术语「安静」：仅 1 个受影响片段 stale/待复核，已确认片段保持，未受影响片段不变。
- 候选对比服务 B：对比不覆盖原译；仅对比视图；接受候选只替换未保护片段，确认/人工片段保持。
- 导出 UTF-8 双语 TXT 与结构化备份；修改后导入备份精确恢复文档/片段且保留保护译文。
- 刷新/重开恢复持久文档与统计。
- 离线 → `waiting_external` → 重连恢复完成，无已完成批次重复。
- 429 Retry-After（rate_limit 服务）→ `waiting_external/HTTP_429` → 切换未完成批次服务到 A → 恢复完成，保留原完成结果。
- 单批 1 段 + 模拟延迟：完成 1 批后暂停 → **真正关闭并重启 Chromium 持久 profile** → 恢复任务；恢复请求未包含任何已完成批次 segment（doneBefore=1，resumedCalls=2）。
- 双标签页同段编辑：Tab B 过期保存被拒绝并提示「译文已被其他标签页更新，已重新载入」，Tab A 修改保留。
- 新语言对导入已有双语 TXT：写入 `imported_translation` 层。
- 移动端截图 `09-translation-mobile.jpg`，无横向溢出（页面视口截图）。

### 2. EPUB、真实 ASR 转写与远端授权门禁 — `scripts/translation-sources-accept.mjs`
证据：`translation-sources/results.json`、`01..04-*.jpg`。

- EPUB 导入 → 翻译工作区 → 6 段模拟译文持久化。
- 未知费用远端服务（回环 chat 模拟）：预览显示「费用未知」（非免费）；未勾选费用授权时开始按钮禁用；跨标签页开启「完全本地模式」后启动 → `waiting_authorization/LOCAL_ONLY_BLOCKED`；关闭后恢复 → `waiting_budget/OPERATION_IDENTITY_REQUIRED`；期间模拟提供者调用数不变（未触达 transport）。
- 使用 `espeak-ng` 原创英文语音 + 本机 whisper.cpp 真实识别 → 校订转写 → 翻译工作区（源语言 en，目标 zh-Hans）→ 模拟译文；源转写文本/版本未被翻译修改。
- 私人正文/译文未出现在 localStorage。
- 真实本地翻译模型/运行时不可用：BLOCKED（未下载模型，未伪造）。

### 3. R4-R2 真实浏览器验收 — `scripts/r4-accept.mjs`
证据：`r4-browser/results.json`、`r4-protected-apply.jpg`、`r4-protected-mobile.jpg`。
见 `PHASE_II_4_R2.md`（R4-01 重复逻辑引用/R4-02 重识别后顺序/R4-03 非连续保护与 undo）。

## 协议矩阵（PASS，Node + 真实本地 HTTP 回环模拟器）
`tests/translation-protocol.test.ts` 13/13：
- 本地翻译适配器 loopback 校验、健康检查、结构化/纯文本、usage/requestId、HTML/非法 JSON/HTTP200 业务失败。
- 乱序按 ID 重映射、合法相同译文、缺失/重复/未知/空白/拒答/解释/错误语言/截断/异常长度。
- 429 Retry-After、单次 429 重试成功、超时、连接中断、HTTP 5xx → 脱敏错误与等待分类。
- 纯文本每批单段。
- Chat-like 结构化 JSON、401/409/非法 JSON/拒答；consent/localOnly/凭据撤销发送前阻断（0 次 transport 调用）。
- 所有真实外部端点被拒绝/未调用。

## 自动化回归（本轮全部 PASS）
| 命令 | 结果 |
| --- | --- |
| `npm run lint` | PASS（0 error） |
| `npm run typecheck` | PASS |
| `npx vitest run --maxWorkers=1` | PASS 39 files / 486 tests（基线 452 + 34 新） |
| `npm run build` | PASS（无 >500kB 警告，见性能报告） |
| `git diff --check` | PASS |
| `node scripts/direct-probe.mjs --self-test` | PASS |
| `npm run test:browser -- smoke` | PASS |
| `npm run test:account` | PASS |
| `npm run test:services` | PASS |
| `npm run test:text` | PASS（32 checks） |
| `npm run test:audio` | PASS（15 checks） |
| `npm run test:audio-v` | PASS |
| `npm run test:audio-r2` | PASS |
| `npm run test:audio-r3` | PASS（R3 ACCEPT PASS） |
| `npm run test:asr-r` | PASS（4 checks / 18 mock calls） |
| `npm run test:asr-store` | PASS（13 checks，100/1000 窗口、双标签、重启恢复） |
| `npm run test:asr-guard` | PASS（模拟违规永不 PASS） |
| `npm run test:resource-guard` | PASS（真实页大小 16384B、双阈值窗口） |
| `npx vitest run tests/review-fixes-11.test.ts` | PASS 10/10 |
| `npx vitest run tests/translation.test.ts` | PASS 11/11 |
| `npx vitest run tests/translation-protocol.test.ts` | PASS 13/13 |
| `node scripts/r4-accept.mjs` | PASS 4 checks |
| `node scripts/translation-accept.mjs` | PASS 16 checks |
| `node scripts/translation-sources-accept.mjs` | PASS 5 checks |
| `node --expose-gc --experimental-transform-types scripts/translation-perf.mjs` | PASS |
| `node scripts/ui-size-perf.mjs` | PASS |

历史重型任务（30 分钟音频 endurance/既有真实 whisper 长音频/真实模型质量）本轮授权明确不重复；未重新运行（NOT RUN this round），相关内容未受影响，历史 PASS 证据保留在既有文档（版本说明：提交 `0bb27b2`/`5095efe`）。本轮已执行音频/ASR 回归与单宿主/懒加载验证。

## 状态汇总
- PASS：翻译领域/任务/术语表/工作区/事务/协议/候选/导入导出/离线/429/切换/暂停重启恢复/双标签冲突/EPUB/ASR 校订转写来源/R4-R2/回归/性能/懒加载/单音频宿主/资源守卫。
- FAIL：无本轮验收失败项（开发中失败的浏览器测试均已修复并重跑通过）。
- PARTIAL：对外部供应商真实协议路径仅完成回环模拟与授权守卫验证，未进行真实外部调用。
- BLOCKED：真实本地翻译模型/运行时（无可用运行时/模型且禁止下载额外大模型）；真实外部免费/收费直连（D03–D07 授权为零）。
- NOT RUN：真实翻译质量评估、批量 TTS、社区、商业化、Phase III、公网部署、本轮未重复的历史重耐力测试。
