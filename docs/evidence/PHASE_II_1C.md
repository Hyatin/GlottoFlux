# Phase II-1C 实施证据 · 真实服务接入、统一服务执行体系与 II-1B 评审修复

- 基准提交：`17aa0692d4c807c7e8b130c56a933ed647be5929`
- 分支：`phase-ii/content-and-direct-services`
- 日期：2026-12-31
- 范围：B-R01–B-R06 修复与 II-1C.1–II-1C.5 可执行工作。未进入 II-2、II-3、Phase III；未部署；未合并 main；未 force push；未读取用户密钥；未调用付费/真实外部供应商；未产生外部费用。
- 本轮提交：见 Git 历史及最终交付报告（代码、测试、脚本、证据与文档同批提交；远程分支 HEAD 以 `git ls-remote` 验证记录在最终报告）。

## 1. 总体结论

- **B-R01–B-R04 在基准 `17aa069` 上全部复现失败**，修复后原始复现测试全部通过（`tests/review-fixes-4.test.ts`，4/4）。
- **B-R05/B-R06**：凭据生命周期（共享保护、独立创建、显式解除、孤立清理、会话清除、登出/账户删除）与配置 CAS 并发冲突已实现，并通过单元测试与真实 Chromium + IndexedDB 回归。
- **II-1C.1** 统一服务执行器 `packages/application/src/executor.ts` 完成，核心调度器仍无网络/执行器依赖；覆盖授权、隐私、预算、未知费用、凭据、并发、取消、限流、重试、幂等、响应校验、结算与错误脱敏。
- **II-1C.2** 浏览器原生能力真实探测完成：Chromium 156.0.8078.159 中 `Translator` 未定义（BLOCKED）、`SpeechSynthesis` 0 个语音（不可用）、`SpeechRecognition` 未声明本地（remote_dependent/unknown）；未自动下载语言包或启动麦克风，未回退远端。
- **II-1C.3** 隔离本地 `node:http` 模拟服务与 Chromium 回环 CORS 真实 HTTP 验证了 OpenAI 兼容、DeepSeek、MiMo、本地模型、自定义 Endpoint、LibreTranslate 及 MyMemory 模拟协议；明确区分“模拟供应商”、“真实 HTTP 协议”与“真实外部/模型生成”。
- **II-1C.4 / II-1C.5** AI 服务试验区（翻译/对比/复制/清除/取消/重试/耗时费用/TTS 试听/短音频 ASR 入口）、凭据管理、导入预览、普通/高级视图与浅蓝主题完成；真实 Chromium 验收 **57 项 PASS、16 张新截图**（`docs/evidence/if2c/`，未覆盖 II-1B 的 `if2` 截图）。
- **自动化验证**：`npm run lint`、`npm run typecheck`、`npm test -- --maxWorkers=1`（**23 文件 311 项全部通过**）、`npm run build`、`git diff --check`、`node scripts/direct-probe.mjs --self-test`（`SELF TEST PASS`）、`npm run test:browser -- smoke`（PASS）、`npm run test:account`（exit 0）、`npm run test:services`（PASS）。
- **未达成/保持 BLOCKED**：免费客户端直连 P0 仍 BLOCKED；真实外部免费/付费供应商调用 NOT RUN；真实浏览器 en↔zh 翻译样本 BLOCKED；真实 TTS 物理输出/听感 NOT RUN；真实 ASR 识别 NOT RUN（仅本地测试适配器占位并明确标注）；长篇 MyMemory D03–D07 未通过。

## 2. B-R01–B-R06 原始复现与修复

### 2.1 原始失败证据

在基准 `17aa069` 未修改源码时新增 `tests/review-fixes-4.test.ts` 运行，日志保留于 `/tmp/gf-review4-before.log`：

```text
tests/review-fixes-4.test.ts (4 tests | 4 failed)
 × does not mark a text/html login page as available
 × does not send the retry request after localOnly becomes true during backoff (expected 2 to be 1)
 × waits according to Retry-After: 60 rather than a hardcoded short delay (expected [100] to deeply equal [60000])
 × keeps localOnly enabled after export/import roundtrip (expected false to be true)
Test Files  1 failed (1)
Tests       4 failed (4)
```

| 编号 | 基线问题 | 修复 | 验证 |
|---|---|---|---|
| B-R01 | HTTP 200 `text/html` 登录页被标记 `available` | `parseJsonProtocol` 校验 content-type/非空/JSON；`providerErrorInBody`；OpenAI 系严格校验 `data` 非空模型数组、所选模型存在；LibreTranslate 校验语言数组；自定义校验握手；`ServiceTestChecks` 记录网络/协议/身份/模型/能力/执行分项 | `review-fixes-4`、`ii-1c` 协议测试、Chromium mock 登录页/空列表/缺失模型/业务错误/401 |
| B-R02 | 重试退避期间切换本地模式仍发第二次请求 | 每次尝试前与发送前紧邻同步 `checkRuntime`；覆盖本地模式、禁用、版本变化、身份切换、账户登出、凭据删除/撤销、授权错误、取消；Web 端通过非涉密 localStorage 元数据与凭据引用镜像同步跨标签页状态；不依赖 React 闭包 | `review-fixes-4`、`ii-1c` 7 类实时状态 + 最终发送前检查 + 取消 + 真实运行时重检 |
| B-R03 | 429 `Retry-After: 60` 被硬编码等待 100ms | 解析数字秒与 HTTP-date；`maxRetryWaitMs`（默认 60s）上限；超限返回 `retryAfterMs`/`resumeAfterMs` 并写入共享 `RateLimitStore`；429/5xx/网络错误有界重试；取消在睡眠后生效 | `review-fixes-4`、`ii-1c` 秒/日期/共享限流恢复/有界 5xx/网络重试/取消/真实 HTTP 429 |
| B-R04 | 本地模式 true → 导出 → 导入后变 false | `previewServiceImport` 预览新增/冲突/覆盖/保留/未变化/删除/默认清除/本地模式前后/不导入凭据/远端禁用；导入合并以当前状态为基准，永不关闭 `localOnly`、不静默删除或覆盖；远端默认禁用、剥离 `credentialRef` | `review-fixes-4`、`ii-1c` 预览/合并含现有服务、Chromium 导出导入预览与本地模式保持 |
| B-R05 | 共享凭据误删风险、缺少生命周期管理 | 服务删除不删除凭据；服务内删除共享引用被阻止；`clearCredentialReferences` 显式解除并升级版本/清理健康；`credentialUsage`/`canDeleteCredential`/`orphanCredentialRefs`；凭据管理 UI 独立创建/解除/孤立清理/会话清除；登出清会话；账户删除删账户服务库与凭据；已生成内容不动 | 单元 B-R05；Chromium 真实 IndexedDB 共享引用、删除服务后保留、显式解除、孤立清理、登出/账户删除 |
| B-R06 | 两标签页并发保存静默覆盖 | `saveServiceCenter(owner,state,expectedRevision)` IndexedDB 事务 CAS 校验；冲突返回 `SERVICE_REVISION_CONFLICT` 并载入最新状态、不覆盖对方；重试保存基于最新状态合并不同服务修改；无永久配置历史 | 单元导入/状态；Chromium 两标签页不同服务编辑冲突、重试合并、刷新后两处保留 |

### 2.2 既有断言修订说明

按 B-R01 严格协议规则，`tests/service-center.test.ts` 两项 II-1B 夹具/断言明确修订并保留理由：

1. 本地测试适配器 TTS：旧测试期望 `mimeType='local-test'`；现改为真实 WAV 测试音 `audio/wav` 且校验 `audioBase64` 存在，用于试验区试听。原断言基于错误的“占位 mime 即可”规则。
2. OpenAI 兼容 mock 成功响应：旧夹具 `{"data":[]}` 无 `content-type`；现返回 `content-type: application/json` 且 `data:[{id:'chat-model'}]`。旧断言基于“空模型列表也视为可用”的错误规则，与 B-R01 冲突。

其余既有测试（274 项）全部保留通过；新增 `review-fixes-4` 4 项与 `ii-1c` 33 项，共 311 项。

## 3. 统一服务执行器架构（II-1C.1）

文件：`packages/application/src/executor.ts`、`packages/application/src/index.ts`、`packages/contracts/src/service-center.ts`。

- 输入：`capability`、`serviceId` 或能力默认服务、`taskId`、能力参数、`explicitConsent`、`paidAuthorized`、结构化预算 `operation`、可选 `idempotencyKey`/取消信号。
- 执行顺序：
  1. 运行态账户/身份/授权错误、取消检查；
  2. 解析服务（精确能力默认、无静默回退），检查启用、能力、适配器解析、语言、本地模式与显式外发同意；
  3. 收费/未知费用要求独立付费授权；预算请求（已知/未知）经 `BudgetLedger`；付费/未知缺结构化 `operation` 返回 `OPERATION_IDENTITY_REQUIRED`；
  4. 本地凭据解析与撤销/缺失检查，凭据不进入结果/日志/错误；
  5. 每服务有界并发排队与 `cancel(taskId)` 信号；稳定幂等键合并并发/重复请求，有界缓存完成结果并返回 `duplicate`；适配器带 `Idempotency-Key`；
  6. 适配器 `runtime()` 每次尝试与发送前同步重检最新状态（执行器合并 `getState()`、`getRuntime()` 跨标签页服务元数据、凭据存在镜像、取消、身份/账户）；
  7. 共享 `RateLimitStore`、`Retry-After` 解析/上限、有界重试由适配器执行；
  8. 响应能力/必要字段校验；已知费用结算、未知费用释放未知占位并返回 `{known:false, chargedMinor:null, reason}`，不伪造为 0；失败释放；
  9. 错误仅输出规范化 `{code,category,retryable,suggestion,retryAfterMs?,resumeAfterMs?}`，不包含上游原文或密钥。
- 测试：执行器授权/同意/本地模式/付费/未知费用/预算结算/幂等并发/并发排队/取消/凭据解析与删除撤销/错误脱敏/实时运行时重检。
- 边界：`packages/core` 未引入执行器、网络、浏览器或存储依赖；执行器不持久化服务配置修改历史。

## 4. 适配器与协议矩阵（II-1C.3）

真实 HTTP 验证方式：`tests/ii-1c.test.ts` 启动隔离 `node:http` 服务（127.0.0.1 随机端口），使用真实 `fetch` 传输；Chromium 验收启动独立 127.0.0.1:4297 模拟供应商并启用 CORS 头，应用在 127.0.0.1:4296 通过真实浏览器 `fetch` 调用。

| 适配器 | 协议/校验 | 本轮真实 HTTP 行为验证 | 真实外部/模型生成 |
|---|---|---|---|
| local test | 9 能力、`testOnly`、WAV 测试音 | Chromium 本地测试（零网络） | 模拟，非真实模型/语音质量 |
| openai-compatible | `/models` 严格 JSON/非空/模型存在；`/chat/completions` choice/message/content | 本地服务器验证成功、401、429 Retry-After、5xx、超时、取消、断网、非 JSON、业务错误；Chromium 登录页/空列表/缺失模型/业务错误/401/有效凭据 | **未调用真实外部供应商** |
| deepseek-compatible | 独立适配器同严格 OpenAI 协议 | 本地 HTTP `/models` 与 `/chat/completions` 成功 | 未使用真实 DeepSeek 计划/密钥 |
| xiaomi-mimo-compatible | 同上 | 本地 HTTP 成功 | 未使用真实 MiMo 额度/密钥 |
| local-model | 本地 OpenAI 兼容 HTTP Endpoint | 本地 HTTP 成功；Chromium Lab 翻译真实 HTTP + 取消 + 429 重试 + 错误 | 模拟供应商，非真实本地推理模型 |
| custom-endpoint | JSON 握手 + JSON 输出 | 本地 HTTP 握手成功与错误 | 模拟 |
| libretranslate | `/languages` 数组校验 + `/translate` translatedText | 本地 HTTP 成功 | 模拟，未启动真实 LibreTranslate 实例 |
| mymemory（受限） | 复用既有严格解析/短句限制，降级 | 仅模拟 transport，无真实网络请求 | 真实外部调用 NOT RUN；长文 BLOCKED |
| browser-native | 平台声明分类 | Chromium 探测无 Translator API；返回 unsupported/BLOCKED | 真实翻译样本 BLOCKED |

真实 HTTP 错误矩阵：请求超时（1000ms 超时 vs 1500ms 响应）、取消（AbortSignal 贯穿 fetch）、网络中断（socket destroy → `NETWORK_ERROR`）、429 `Retry-After` 秒与 HTTP-date、5xx 有界重试、凭据隔离（两个凭据各自 Authorization 头、错误不回显）、非 JSON/HTML 拒绝、空译文拒绝、不支持语言拒绝、服务端业务错误体拒绝、凭据缺失零请求。

## 5. 浏览器原生能力真实探测（II-1C.2）

脚本 `scripts/browser-native-probe.mjs`，证据 `docs/evidence/if2c/browser-native-probe.json`。

| 能力 | 真实结果 | 分类/行为 |
|---|---|---|
| 浏览器 Translator API | `self.Translator` undefined（Chromium 156.0.8078.159） | `unsupported`；完全本地模式不可用；`browser-native` 适配器返回 `unsupported`，执行返回 `PENDING_INTEGRATION`，Lab 显示不可用原因；**真实 en↔zh 样本翻译 BLOCKED**，未自动回退远端 |
| SpeechSynthesis | API 存在，`getVoices()` 0 voices | 不可用原因明确；试听入口不伪造语音；不假设离线 |
| SpeechRecognition / webkitSpeechRecognition | 存在，但未声明本地处理 | `remote_dependent/unknown`；不自动启动麦克风；完全本地模式不使用；ASR 不冒充真实识别 |
| 资源预检 | 磁盘总 251.76 GB / 空闲 146.79 GB；内存总 8.45 GB / 空闲 2.50 GB；要求磁盘 >2 GiB、空闲内存 >512 MiB 均满足 | `languagePackDownloadAttempted=false`，不触发下载 |

`apps/web/src/browser-native.ts` 与 `packages/application/src/browser-native.ts` 的分类测试覆盖 supported / unsupported / language_pack_required / user_activation/downloading / available_offline / remote_dependent / unknown 及本地模式规则。

## 6. AI 服务试验区与 UX（II-1C.4 / II-1C.5）

- 入口：`#services` 内 Tab「服务管理 / AI 服务试验区 / 凭据管理」；视图切换「普通视图 / 高级设置」。
- 普通视图显示用途、免费/收费、可用性、数据是否离开设备、支持语言、默认服务、立即试用；高级设置显示 Endpoint、模型、API Key、提示词、并发、超时、重试、费用参数、本机凭据与高级参数。
- Lab 翻译：手动文本（不保存）、内置英文/中文原样短句、源/目标语言；服务 A 与可选对比服务 B；远端服务各自独立显式授权复选框；收费/未知费用服务在 Lab 中阻止且零网络调用（Chromium 验证 mock 请求计数不增）；执行/复制（剪贴板）/清除/取消/重试；显示真实结果、耗时、费用/额度、错误码与修复建议、`testOnly` 明确标签。
- Chromium 实测：本地 HTTP 模拟翻译 `MOCK: The rain stopped before dawn.`；本地测试适配器对比 `[local-test]`；取消延迟请求 → `cancelled`；`Retry-After: 1` 429 重试 2 次、耗时约 1.3–1.4s；业务错误 `PROVIDER_ERROR` 且不泄漏模拟密钥；不支持语言拒绝；清除结果。
- TTS 试听：选择合成服务/语言/音色/语速/文本；本地测试适配器返回 `audio/wav` 测试音并可试听；试听前暂停故事播放；结束/停止不影响故事游标、焦点与累计学习状态；Chromium 断言故事状态 `paused`、游标不变、焦点 `confirmedMediaMs` 在暂停后不再变化；浏览器语音合成无语音时按钮禁用并显示原因。
- ASR：短音频文件选择、语言、服务选择；本地测试适配器返回 `[local-test] lab-audio:<name>` 并显示“不代表真实语音识别质量”；未实现服务显示不可用原因；浏览器 SpeechRecognition 仅状态说明，不自动启动。
- 播放宿主：`player.tsx` 在 READ_ONLY/无控制器的标签页仍允许 `#services` 渲染服务中心（仅本地配置 UI），不接管、不重建播放宿主；Chromium 验收 mounts=1、controllers=1、closed=0、unmounts=0，F-B 播放期间重复进出服务中心仍保持 `playing`（revision 1→117、eventWatermark 2→245）。
- 样式延续浅蓝设计体系并适配深色、英文、390×844 移动视口无横向溢出。

## 7. 隐私、凭据与并发验证

- **凭据管理真实浏览器验证**：
  - 创建独立会话凭据（不绑定服务），页面正文与请求中无明文；列表显示 ref/mode/引用/孤立状态。
  - 清理孤立凭据；清除本会话凭据。
  - 共享凭据：在真实浏览器 IndexedDB 中为两个服务设置同一 `credentialRef`（当前 UI 无跨服务绑定入口，故以真实 IDB 种子模拟共享状态），删除其中一个服务后凭据仍在且显示“被 1 个服务引用（OpenAI Personal）”；凭据管理显式解除并删除后，剩余服务版本升级、引用移除、凭据删除，已生成内容未动。
  - 登出：账户会话凭据键清理，持久配置保留；重新登录账户配置恢复。
  - 账户删除：真实本地 API 服务（隔离 SQLite）完成注册/登录/登出/删除；账户删除后 `GlottoFlux.services.<accountId>` 被删除、游客库保留；会话 `gf-cred:` 键清空。
- **账户/游客隔离真实浏览器验证**：同一浏览器上下文、同源存储；账户分区只含账户服务，游客分区只含游客服务；关闭账户后游客 UI 仅见游客服务。
- **导入导出**：导出 JSON 无 `credentialRef`、无任何测试密钥；导入预览显示新增、冲突、本地模式 `开启→开启`、不导入凭据、远端默认禁用；确认（保留冲突）后本地模式仍开启、冲突服务保持现状、新增服务写入；无静默删除。
- **配置并发**：两个真实标签页（第二标签页在 READ_ONLY 下使用服务中心）分别编辑不同服务；第二个保存触发版本冲突提示且不覆盖第一标签页修改；基于冲突后最新配置重试保存后，两处修改均保留。
- **零泄漏断言**：Chromium 验收中第三方请求 0、网络请求体无测试密钥哨兵、页面正文无密钥；`docs/evidence/if2c/` 目录搜索无密钥哨兵。
- **已知边界**：浏览器本机存储不加密，同源脚本可读取；已在 UI/规范/ADR-026 明示。

## 8. 真实网络请求日志（Chromium 验收 `results.json`）

`npm run test:services` 记录 115 次页面请求，来源仅本机 127.0.0.1：

| 目标 | 次数 | 说明 |
|---|---|---|---|
| `http://127.0.0.1:4296` | 102 | 应用静态资源、公开 F-B fixture（`/F-B/book.json` 11、`target_full-full0.flac` 2、`native_full-full0.flac` 3）、本机 API 代理（register 1、profile 5、logout 1、login 1、delete 1） |
| `http://127.0.0.1:4297` | 13 | 隔离模拟供应商（仅 `/v1/models` 7、`/v1/chat/completions` 6） |
| 第三方 | 0 | 无任何外部网络请求 |

模拟供应商 13 次请求模式明细：`GET /v1/models`（ok 1、loginHtml 1、emptyModels 1、wrongModel 1、providerError 1、allowOnlyGoodAuth 2）、`POST /v1/chat/completions`（ok 2、delay 1、rateLimitOnce 2、providerError 1）。仅记录 `authPresent`/`authMatchesGood` 布尔与 `Idempotency-Key` 是否存在，不记录密钥。

## 9. 命令与性能证据

| 命令 | 结果 |
|---|---|
| `npm run lint` | PASS（0 error） |
| `npm run typecheck` | PASS |
| `npm test -- --maxWorkers=1` | PASS：23 文件 / 311 项，约 18.7s（单 worker，树莓派） |
| `npm run build` | PASS：player JS 359.12 kB / gzip 113.87 kB；client JS 188.33 kB / gzip 59.14 kB；CSS 62.85 kB |
| `git diff --check` | PASS |
| `node scripts/direct-probe.mjs --self-test` | `SELF TEST PASS`（exit 0） |
| `npm run test:browser -- smoke` | PASS（Chromium 156.0.8078.159，first boundary 1 playing / reload ok） |
| `npm run test:account` | exit 0（最终行 `A01 throttling OK`，含 SQLite/HTTP 回归） |
| `npm run test:services` | PASS：57 项检查、16 张截图、13 次确认对话框全部接受、0 第三方请求、0 密钥泄漏 |

测试分层：纯逻辑单测（执行器、适配器协议/重试/运行时、浏览器原生分类、导入/凭据）；真实本地 HTTP 协议测试（Node 真实 HTTP，不涉及外部网络）；真实 Chromium 浏览器与 IndexedDB 验收；真实外部供应商、真实模型生成、真实物理音频输出、真实语音识别、人工听感均 **NOT RUN / BLOCKED**（见下）。

## 10. 截图（`docs/evidence/if2c/`，未覆盖 II-1B `if2`）

1. `01-services-simple.jpg` 普通视图桌面浅色
2. `02-services-advanced-editor.jpg` 高级设置与凭据
3. `03-services-error-login-html.jpg` HTTP 200 登录 HTML 错误状态
4. `04-lab-translation-empty.jpg` 试验区初始
5. `05-lab-translation-result.jpg` 真实本地 HTTP 翻译结果与复制状态
6. `06-lab-error.jpg` 业务错误脱敏
7. `07-lab-tts-audition.jpg` TTS 试听与故事暂停
8. `08-lab-asr.jpg` 短音频 ASR 入口（模拟占位标注）
9. `09-credentials-manager.jpg` 凭据生命周期管理
10. `10-services-local-only.jpg` 完全本地模式与远端阻止
11. `11-import-preview.jpg` 导入影响预览与本地模式保持
12. `12-two-tab-conflict.jpg` 两标签页版本冲突提示
13. `13-services-dark.jpg` 深色主题
14. `14-services-english.jpg` 英文界面
15. `15-lab-mobile.jpg` 移动试验区（390×844）
16. `16-services-mobile.jpg` 移动服务管理

附加：`browser-native-probe.json`（真实 Chromium 原生能力探测）、`results.json`（验收检查/请求/网络目标/播放审计/对话框）。

## 11. 已知限制、失败证据与未运行项

- **失败证据与修复**：基准 B-R01–B-R04 4 项失败（`/tmp/gf-review4-before.log`）；首次 Chromium 验收迭代中修复了：本地模型 Endpoint 在高级视图隐藏、本地模型 HTTP transport 未传入、健康记录未传播 `checks`、mock `/models` 未模拟业务错误、空值选项断言、试听暂停基线时机、导入预览显示 ID、第二标签页 READ_ONLY 下服务中心不可用（改为允许服务中心渲染）、账户删除按钮 aria-label 选择器。最终全部通过。
- **真实外部网络**：本轮未调用任何真实外部/付费供应商；DeepSeek/MiMo/OpenAI 兼容/LibreTranslate/自定义/本地模型仅验证真实 HTTP 协议对接隔离模拟服务。不把模拟供应商标记为真实模型生成。真实免费/付费 D01–D07、真实长篇、真实模型质量 NOT RUN。
- **免费客户端直连 P0**：仍 BLOCKED，未因本轮统一执行器或模拟供应商而被声称通过。
- **浏览器原生翻译**：真实 Chromium 无 `Translator` API，en↔zh 真实样本 BLOCKED；未下载语言包（资源预检满足但不自动触发）。
- **TTS/ASR**：本地测试适配器生成 WAV 测试音并验证试听所有权；未验证真实扬声器物理输出与听感；headless Chromium 无语音；真实 ASR 未实现，仅占位文本并明确标注，真实识别 NOT RUN。
- **共享凭据浏览器验证**：以真实 IndexedDB 写入共享引用种子模拟两服务共享（UI 尚无一键绑定已有凭据入口），随后全部删除/解除/保留操作走真实 UI 与存储。
- **跨标签页实时重试的本地模式切换**：单元测试 `review-fixes-4`/`ii-1c` 覆盖运行时回调与最终发送前检查；Chromium 验证本地模式 UI 阻止、导入保持、跨标签页 CAS 冲突；跨标签页在退避期间切换本地模式的完整浏览器时序未单独自动化，列为 NOT RUN（由跨标签页元数据同步机制与单元测试覆盖）。
- **存储加密**：浏览器凭据持久存储不加密，不提供加密承诺；页面/规范已明示。
- **工作树未提交期间**的 `/tmp` 日志与调试文件不进入 Git；`docs/evidence/if2c/` 仅保留最终通过证据与截图。

## 12. 交付状态

- 代码、测试、脚本、ADR-027、规范、验收矩阵、架构/直连/计划/进度文档与本证据提交到 `phase-ii/content-and-direct-services` 并推送；精确提交哈希、远程分支 HEAD 与推送结果记录于本轮最终中文报告。
- 停止于 II-1C 可执行范围；未进入 II-2、II-3、Phase III；未部署、未合并 main、未 force push。
