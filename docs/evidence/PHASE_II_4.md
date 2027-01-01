# Phase II-4 证据与验收报告 · 原声识别、分块任务、转写校订与内容制作工作区

- 基准：`a82b28b780746840121ee11b157c42a2dabf965c`；实现提交见最终交付说明（分支 `phase-ii/content-and-direct-services`）。
- 规范：[Phase II-4 规范](../PHASE_II_4_SPECIFICATION.md)、[ADR-033](../adr/0033-original-audio-asr-transcription.md)、[人工验收指南](../OWNER_VALIDATION_II_4.md)。
- 授权边界：本轮真实供应商外发权限为零；仅隔离本地识别与隔离本地模拟协议；未进入自动翻译、批量 TTS、社区后台、Phase III 或公网部署；未使用收费模型、真实 API 密钥或真实外部供应商。

## 1. 状态总览

| 阶段 | 内容 | 状态 | 证据 |
|---|---|---|---|
| II-4.0 | 原声识别架构与 ADR-033 | **PASS** | `docs/adr/0033-original-audio-asr-transcription.md`、规范 §1–2、`tests/asr.test.ts` 信任不变量 |
| II-4.1 | 语音识别任务与音频分块 | **PASS** | `packages/contracts/src/asr.ts`、`packages/application/src/asr.ts`、`tests/asr.test.ts`（分块/重叠/核心裁剪/生命周期/恢复/缓存复用/失效）、`scripts/asr-task-perf.mjs`（100/1000/10000 窗口） |
| II-4.2 | ASR 适配器及真实本地识别最小闭环 | **PASS（本地真实闭环 + 本地模拟协议）**；真实外部供应商 **BLOCKED**（权限为零）；浏览器原生执行 **NOT BUILT / 明确降级**；平台托管 **NOT BUILT（兼容占位）** | `docs/evidence/asr/CAPABILITY_MATRIX.md`、`docs/evidence/asr/real-local-probe.json`、`tests/asr-service.test.ts`、`scripts/asr-accept.mjs`、`docs/evidence/asr/results.json` |
| II-4.3 | 转写校订与媒体时间映射 | **PASS** | `tests/asr.test.ts`（编辑/确认/待复核/拆分/合并/调时/撤销/恢复/重识别保护）、真实浏览器验收 |
| II-4.4 | 真实内容制作工作区及验收 | **PASS**（验收 18 项；真实桌面/移动截图；人工验收指南） | `docs/evidence/asr/results.json`、`docs/evidence/asr/desktop-transcript.jpg`、`docs/evidence/asr/mobile-transcript.jpg` |
| 隐私专项 | 客户端自主/隔离/外发授权 | **PASS（本地与模拟范围）**；真实公共供应商探针未运行 **NOT RUN**（无权限） | `docs/evidence/asr/PRIVACY_REPORT.md` |

## 2. 真实本地 ASR 实验报告（隔离运行时，不提交模型）

### 2.1 运行时与模型来源/许可证/大小

| 项 | 值 |
|---|---|
| 引擎 | 官方 whisper.cpp `v1.5.5`（MIT）源码包 `whisper.cpp-v1.5.5.tar.gz`，SHA256 `27fa5c472657af2a6cee63de349a34b23d0f3781fa9b8ef301a940cf64964a79`；本机构建 `main` 二进制 1,260,800 bytes，SHA256 `ffe001822122ac72e5390c87bb2ab874225563c6b08bf94d7ae06a39283b0e14` |
| 模型 | 官方 `ggml-tiny.bin`（`whisper-tiny`），来源 `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin`，许可证 MIT（ggml-org/whisper.cpp）；大小 77,691,713 bytes ≈ **74.09 MiB**（≤300 MiB 上限），SHA256 `be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21` |
| 存放 | 仅解压/下载到 Git 忽略目录 `test-results/asr-runtime/` 与项目临时目录；**未提交模型或源码至 Git**；无长期运行服务（测试助手进程仅验收/探针期间启动，finally/SIGTERM 终止） |
| 本机 | ARM64 Raspberry Pi 5，4 vCPU，Linux 6.18，Node v24.24.0，16KiB 页；CPU 3 线程，PCM16 16kHz 单声道 |
| 输入样本 | 全部为 espeak-ng 本地合成原创语音（无商业书籍/受版权文本），ffmpeg 转 16kHz 单声道；合成语音与真实人声存在域差异，以下 WER/CER 仅用于本轮功能/质量烟测，**不可外推为通用准确率或产品验收结论** |

### 2.2 样本结果（`docs/evidence/asr/real-local-probe.json`）

| 样本 | 实际音频时长 | 识别耗时 | RTF | 峰值 RSS | 温度 前→后 | 段数 | 指标 | 备注 |
|---|---:|---:|---:|---:|---|---:|---|---|
| en-short-10s | 18.2s | 5.19s | 0.285 | 243.5 MB | 50.2→55.1°C | 4 | WER **0.0417** | 时间均在时长内 |
| zh-short-10s | 12.3s | 17.89s | 1.46 | 243.9 MB | — | 1 | CER **0.7879** | tiny 中文识别质量差（同音/繁体误写），如实记录 |
| en-continuous-30s | 36.4s | 10.90s | 0.299 | 281.1 MB | — | 8 | WER **0.0833** | 连续长句重复样本 |
| zh-continuous-30s | 36.8s | 30.44s | 0.827 | 285.5 MB | — | 3 | CER **0.8283** | 中文质量差 |
| en-continuous-60s | 63.8s | 19.51s | 0.306 | 320.2 MB | — | 14 | WER **0.0833** | 段级时间有 1 段末尾 65.6s 超出音频时长（63.84s），`withinDuration=false`；ASR 推测时间不可信，需人工确认 |
| zh-continuous-60s | 61.3s | 44.89s | 0.732 | 308.0 MB | 55.65→56.75°C | 4 | CER **0.8545** | 中文质量差 |
| en-silence-gap | 11.4s | 2.92s | 0.256 | 242.3 MB | — | 2 | WER **0.087** | 含 2s 真实静音间隙，已知语音区间 [0,4378]ms 与 [6378,11392]ms；段级大致对应两段语音 |
| en-multi-segment | 12.2s | 6.54s | 0.535 | 242.4 MB | — | 3 | WER **0.45** | 三段独立短语音拼接（含 0.5s 间隙），识别文本/切分有错，说明段级时间只是推测 |
| en-continuous-180s | 182.2s | 49.30s | 0.271 | 348.6 MB | — | 40 | WER **0.0833** | 3 分钟延长测试（RTF≤1.5 且内存允许） |
| zh-continuous-300s | 306.6s | 115.58s | 0.377 | 361.5 MB | — | 19 | CER **0.8558** | 5 分钟延长测试（同条件允许） |

- 过程如实说明：首次完整探针完成了全部 10 个真实样本后，在失败模式段因探针脚本缺少 `assert` 导入中止；随后修复脚本（新增 `assert` 导入与同报告续跑模式）并修复本地助手对损坏 WAV 的显式拒绝（返回 422 `INVALID_AUDIO_INPUT`），续跑复用同一轮已完成样本的原始测量并重跑失败模式，报告以 `resumedFrom` 标注；未重复执行已成功的重型真实样本。
- 资源与热：探针各阶段 `MemAvailable ≥ 2390.5 MB`，峰值温度 57.85°C，峰值 RSS 361.5 MB，swap 峰值 0 MB；异常与取消测试期间助手临时文件清理。
- 时间范围质量：多数样本段级 `startMs/endMs` 在音频内；en-continuous-60s 出现 1 段越过音频末端，en-multi-segment 段数与真实三段/间隙不完全一致；所有结果保留 `timingGranularity='segment'`、`timingTrust='asr_inferred'`、`trustedAlignment=false`，不生成伪造单词时间。

### 2.3 失败模式（本地助手协议，真实本地识别路径）

| 场景 | 结果 | HTTP/响应证据 |
|---|---|---|
| 纯静音 3s | 明确无语音 | 200，`noSpeech=true`、`transcript=""`、`segments=[]`、`energyRms=0`，不伪造文本 |
| 低能量噪声 2s | 明确无语音 | 200，`noSpeech=true`、`energyRms=0.000217` |
| 损坏 WAV | 显式拒绝 | 422 `INVALID_AUDIO_INPUT`（校验失败不进入引擎） |
| 识别中取消 | 客户端 AbortError，助手终止子进程并清理临时目录，随后新请求可成功 | 取消后下一纯静音请求 200，耗时约 17ms |

## 3. 分块任务性能与资源保护

`scripts/asr-task-perf.mjs` PASS（`docs/evidence/asr/task-perf.json`，Node 实测）：

| 窗口数 | 创建任务 | 入队/处理 | 最终状态 | RSS 前→后 | Heap 前→后 | 有界待选队列 |
|---:|---:|---:|---|---:|---:|---:|
| 100 | 13.18 ms | 11.11 ms | complete | 100.0→100.4 MB | 11.9→13.5 MB | 4 |
| 1,000 | 18.43 ms | 130.48 ms | complete | 100.5→105.4 MB | 14.0→14.6 MB | 4 |
| 10,000 | 118.60 ms | 11,971.15 ms | complete | 106.5→177.9 MB | 17.6→45.1 MB | 4 |

- 每档均验证暂停后未处理窗口保持 pending、取消后窗口为 cancelled；不保存每 tick 历史；任务队列每次仅取有界窗口；费用估算免费为 known/free。
- 音频输入不使用整本 PCM/大 ArrayBuffer：WAV PCM 范围切片仅提取目标窗口并转 16k 单声道；压缩音频仅 ≤16MiB 且 ≤15min 有界解码，超限明确 `AUDIO_DECODE_LIMIT`；助手输入临时文件在任务结束清理；重试复用已完成窗口不重复编码/请求。
- 资源守卫使用修正后的双层 ResourceGuard（系统层 + 进程层，动态 16KiB 页）参与探针/任务性能检查：报告中 `MemAvailable`、温度、磁盘、swap 活动（归一化 pages/2s）与 swap 占用净变化均分列；无违规触发。

## 4. 适配器与协议测试

- `tests/asr.test.ts`：8 项（分块边界/重叠核心、选择范围、静音提示、任务生命周期/取消/暂停/继续/重试/切服务/复用/失效/中断恢复、100/1000/10000 窗口、合并去重、转写编辑/确认/拆分共享锚点/合并多对多/调时/撤销/恢复/重识别保护/字幕复用/间隙、VAD 非语义）。
- `tests/asr-service.test.ts`：8 项（本地 ASR 助手健康/识别/静音/无效输入；OpenAI 兼容 multipart 协议字段与 verbose_json 解析；浏览器原生能力探测与明确降级；统一执行器本地成功/免费费用/同意/localOnly/凭据撤销/发送前取消；**非 loopback 外部 ASR 端点在本轮权限下发送前以 `EXTERNAL_ASR_NOT_AUTHORIZED` 阻止**）。
- 真实外部供应商：**BLOCKED**（本轮外发权限为零，未发起任何真实外网识别请求）；OpenAI 兼容协议仅对隔离本地 HTTP 模拟验证。
- 浏览器原生：探测 `SpeechRecognition`/本地声明能力与明确降级 **PASS**；真实浏览器本地 ASR 执行 **NOT BUILT / PENDING_INTEGRATION**（不静默调用可能远端能力）。
- 平台托管：仅类型/目录兼容占位，**NOT BUILT**。

## 5. 真实浏览器验收与隐私

- `scripts/asr-accept.mjs` PASS 18 项（`docs/evidence/asr/results.json`）：AI 服务中心添加本机 ASR，导入真实语音，真实 whisper.cpp 本地识别，来源/信任标记；点击片段文本/听原声播放并在片段末端停止、暂停、重复本句、上一句/下一句、故事游标/学习统计不变；编辑/确认/待复核/拆分共享锚点/合并/调时/撤销/恢复；选定范围重识别保留已确认修订；刷新与完整重启恢复；桌面 1440×900 与移动 390×844 真实截图（`desktop-transcript.jpg`、`mobile-transcript.jpg`）；中文长音频刷新中断恢复；真实暂停/继续、真实取消；离线编辑可保存、未缓存范围明确 NETWORK_ERROR；隐私标记扫描与游客/账户隔离。
- 隐私专项见 `docs/evidence/asr/PRIVACY_REPORT.md`：ASR 任务/转写仅存 `GlottoFlux.asr.<owner>`，账户删除接入擦除；私人文件名/标题标记未进入账户 API、SQLite、同步 Outbox、localStorage/sessionStorage 元数据、控制台长期日志或服务数据；本地/模拟外发守卫与授权撤销在 transport 前阻止（调用计数 0）。
- 未运行/未证明：真实外部供应商外发与真实公共 API 隐私探针 **NOT RUN/BLOCKED**；真实麦克风浏览器流式识别、模型准确率产品验收、未授权翻译/TTS **NOT RUN**。

## 6. 工程回归结果

以下回归在最终代码 `06d1fdcdd4217c6c8e4cc3b023eab745479142b3`（含转写点击文本/暂停/重复当前句/上一句/下一句、同范围停止后重播修复与任务按钮独立标签）及此前同一功能代码 `ea25f86`/`fdf3e6a` 上执行；重型浏览器验收单 worker 串行，临时目录使用项目内 `test-results/tmp`。最终提交 `06d1fdc` 上已重跑并通过：lint、typecheck、build、unit（33 文件/414 项）、`test:asr`（18 项）、`test:audio-r3`（4 项）、`test:audio-recovery`；其余下列回归在 `ea25f86`/`fdf3e6a` 上逐项 PASS。共享主机他项目构建占用约 3GB 内存期间未在 `06d1fdc` 再次重跑其余重型浏览器回归，不宣称重跑：

- `npm run lint` PASS；`npm run typecheck` PASS；`npm test -- --maxWorkers=1` PASS **33 文件 / 414 项**；`npm run build` PASS；`git diff --check` PASS。
- `node scripts/direct-probe.mjs --self-test` PASS；`npm run test:browser -- smoke` PASS；`npm run test:account` PASS。
- `npm run test:services` PASS 16 张截图（输出重定向至 `docs/evidence/r3/regression/services/`，保留旧 `phase-ii-v/services-regression`）；首跑在服务导航期间播放恰逢步骤间隙返回 `gap`，未放宽断言重跑通过。
- `npm run test:text` PASS 32 项 / 11 图（`docs/evidence/r3/regression/text/`）；`npm run test:audio` PASS 15 项 / 9 图（`docs/evidence/r3/regression/audio/`）；`npm run test:audio-v` PASS 11 项（`docs/evidence/r3/regression/audio-v/`）。
- `npm run test:audio-staging` PASS（`docs/evidence/r3/regression/audio-staging/`）；`npm run test:audio-r2` PASS（`docs/evidence/r3/regression/audio-r2/`）；`npm run test:audio-recovery` PASS（`docs/evidence/r3/regression/audio-recovery/`，非零范围沿用种子截断版本标识触发 `needsReview=true` 保守复核，位置/范围/资产恢复误差正常）；`npm run test:text-perf` PASS（`docs/evidence/r3/regression/text-perf/perf.json`）。
- `npm run test:audio-r3` PASS 4 项（`docs/evidence/r3/results.json`）；`npm run test:resource-guard` PASS 8 项（`docs/evidence/r3/resource-guard-regression.json`）。
- `npm run test:asr` PASS 18 项真实浏览器检查（`docs/evidence/asr/results.json`）；`npm run test:asr-probe` PASS（`docs/evidence/asr/real-local-probe.json`，详见 §2）；`npm run test:asr-perf` PASS（`docs/evidence/asr/task-perf.json`，详见 §3）。
- V01–V10 真实场景（历史证据复用，未在本轮重跑）：**复用历史证据**：V01–V10 重型真实场景沿用上一轮已通过证据 `docs/evidence/PHASE_II_3_V_FINAL.md` 与 `docs/evidence/phase-ii-v/combined-summary.json`（原最终功能提交 `86518b1a79b465471199b822557abcddd65d7892`，11 个结果文件 / 55 项检查 PASS）。本轮仅将其中 `v-text-large.mjs`/`v-audio-large.mjs`/`v-sleep-timer.mjs` 的守卫接入共享双层 ResourceGuard，其守卫逻辑由 `test:resource-guard` 回归覆盖；这些重型场景本轮未重新执行，不宣称新提交下重跑。

## 7. 已知限制

1. 隔离真实引擎为 tiny 模型 + espeak 合成语音，中文 CER 约 0.79–0.86，英文 WER 约 0.04–0.09；不代表真实主播/噪声/多说话人场景准确率。后续如需更高质量模型须独立授权，且受模型总下载 ≤300MiB 约束；本轮不下载额外/更大模型。
2. 时间标记仅为段级 `asr_inferred`；过长/拼接音频可出现段末尾超出音频时长或切分偏差，界面/契约明确不建立可信对齐、不推进故事或学习进度，需人工确认后才作为人工确认时间。
3. 浏览器原生 ASR 执行与平台托管后台不建设；外部供应商真实调用被本轮权限阻止；翻译/TTS 仅定义准入条件，不实现。
4. 共享主机 `/tmp` 为 4GiB tmpfs，测试期间曾被他项目临时数据占满；本轮全部脚本/浏览器改用项目内临时目录 `test-results/tmp`（位于可用 139GiB 根盘），不删除他项目数据。

## 8. 后续翻译/TTS 准入条件（本轮不执行）

1. 新的所有者授权与 ADR，明确范围、供应商、费用与隐私边界；不得默认沿用本轮零外发权限。
2. 仅在人工确认/人工修订或明确标注审核状态的转写片段上建立翻译/TTS 依赖，或建立经独立审核的可信对齐；不得把 `asr_inferred` 段级时间直接当可信切片。
3. 服务费用/配额已知并经显式付费同意；预算账本、限流、幂等与取消语义接入统一执行器；未知费用阻断。
4. 私人内容本地优先与显式内容发送同意；凭据隔离、供应商选择性、错误不静默切换；完整隐私与保留/删除策略证据。
5. 真实音频输出、播放整合与人工听感验收证据；不得用模拟运输/本地测试适配器替代真实供应商证据。
