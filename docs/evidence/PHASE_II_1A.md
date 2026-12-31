# Phase II-1A 实施证据 · 免费客户端直连调查与真实探针

- 日期：2026-12-31（UTC 查验）
- 分支：`phase-ii/content-and-direct-services`
- 范围：官方文档/条款核查、免密钥客户端直连原型、公共原创样例真实请求、本地模拟恢复/限额测试、D01–D07 状态记录。
- 未发送任何用户私人稿件、账户信息或凭据；未注册任何付费资源；未部署。

## 1. 结论摘要

1. **MyMemory 公开 GET**：在干净 Chromium 156 上下文、本地 HTTP 来源、无凭据条件下对 6 条固定原创公开短句发起真实 CORS 请求，6/6 返回 HTTP 200 且浏览器可读取译文；单向合计 171 字符 / 187 字节，耗时约 439–689 ms/条。HTTP 200 不自动提升为整书能力结论。
2. **授权边界**：MyMemory 官方条款禁止“一次翻译超过一个段落”、禁止转售其服务（未经明确同意）、禁止爬取/绕限，并声明**收集并长期保存任何提交的片段（无论公有或私有）**，可与外部机器翻译合作伙伴共享。因此：
   - 公开短句/单句匿名验证（本探针）在官方文档与条款允许范围内进行；
   - 商业化集成、整书自动批量处理未获得明确授权，**长文免费直连门禁保持 BLOCKED**。
3. **Google Cloud Translation** 官方认证文档要求 Google Cloud 项目与 API key 或服务账号/ADC；**不是免密钥直连**。
4. **Microsoft Translator** 官方认证文档要求 `Ocp-Apim-Subscription-Key` / Bearer 令牌；**不是免密钥直连**。
5. **浏览器原生翻译（Chrome Translator API）**：官方文档说明 Chrome 桌面版 138+ 可用、语言包按需下载、需用户激活触发下载。本机 Chromium 156 干净上下文检测到 `Translator` 为 function，`availability({en→zh})` 返回 `downloadable`；未下载语言包、未创建翻译器、未验证真实译文，不能替代 P0。
6. **LibreTranslate 官方托管站**：官网要求 API Key；空请求返回 400 `{"error":"Visit https://portal.libretranslate.com to get an API key"}`，虽带 CORS 头但需密钥；**不是免密钥直连**。开源 AGPLv3 自托管属于本地/自托管类别。
7. **DeepL API**：官方页面提供 “Free API Key” 注册入口，需账户/API key；**不是免密钥直连**。
8. **免费在线大语言模型**：抽查 Gemini API（官方 API key 文档）、Groq（API Keys 文档）、OpenRouter（API key 文档）均依赖 API key；本轮未发现免密钥、获授权且可从浏览器直连的公共 LLM 接口。本地 LLM（如自托管）属本地类别，不作为 P0。
9. **免费 TTS/ASR**：未发现已核实授权、免密钥、可直接浏览器调用的第三方免费 TTS/ASR 服务。浏览器内置 `speechSynthesis` 与 `webkitSpeechRecognition` 存在（见探针），但属浏览器内置类别且本轮未做实际语音/音质/隐私验证。本地/自托管（Piper、Whisper、transformers.js 等）属本地类别，不作为 P0。
10. **P0 判定**：短句公共样例直连技术可行（MyMemory）；**符合“无需 API Key/付费/自建 + 授权免费 + 长篇商用”的免费客户端直连通道仍 BLOCKED**。继续保留 D01–D07 分项证据，不以 BYOK、本地模型、浏览器内置、平台代理或模拟接口替代。

## 2. 候选矩阵

| 服务/类别 | 官方文档（查验日期） | 授权范围与条款要点 | 费用/免费额度 | 认证要求 | 浏览器 CORS | 适用语言 | 输入限制 | 速率/配额 | 批量能力 | 数据处理与隐私 | 商业集成条件 | 长篇小说适用性 | 真实验证结果 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| MyMemory 公共 GET | https://mymemory.translated.net/doc/spec.php ; /doc/usagelimits.php ; /terms-and-conditions（2026-12-31） | 机器自动访问允许但不得违反 DON'Ts：不得爬取、不得一次翻译超过一个段落、不得绕限、不得未经明确同意转售 Translated 服务 | 免费；匿名 5000 字符/日；带有效邮箱 `de` 参数 50000 字符/日；白名单 150000 字符/日，仅限成熟 CAT 工具，仅用 get 的个人项目不符合白名单 | 无（匿名）；key 仅用于私有记忆库/可选 | 允许：curl 响应 `access-control-allow-origin: *`；干净 Chromium fetch `type=cors` 成功读取 6/6 | ISO/RFC3066，如 en↔zh-CN 实测可用 | 每段 UTF-8 最多 500 字节；GET 参数 | 5000 字符/日匿名；响应出现未文档化 `retry-after` 头（如 48651/49493 秒），未依赖 | 禁止一次多段/多段落；单句级可 | 条款：收集并长期保存任何提交片段（公有/私有）；可与外部 MT 伙伴共享；公有数据归 Translated | 转售需明确同意，本轮未取得；功能集成条款未明确，保守限制为单句公开样例 | 不适合：500k 字符单语至少需 100 个配额日，且多段落批处理被条款禁止 | **真实浏览器 6/6 成功**（单句、双章短样，171 字符）；长文未通过 |
| Google Cloud Translation | https://docs.cloud.google.com/translate/docs/authentication（2026-12-31） | 官方云 API，按项目计费/配额 | 可能有免费层，是否计费以项目为准，未注册测试；0 费用未使用 | 必须：Google Cloud 项目 API key 或服务账号/ADC | 未在浏览器测试（非免密钥） | 多语言 | 按 API 限制 | 按项目配额 | 支持，但属官方 API | Google Cloud 条款 | 需 API key/项目 | 可作为 BYOK/官方 API 后续选项，不满足免密钥 P0 | NOT RUN / 不适用免密钥门禁 |
| Microsoft Translator | https://learn.microsoft.com/azure/ai-services/translator/text-translation/reference/authentication（2026-12-31） | Azure AI Translator，订阅资源 | 按 Azure 订阅；未使用 | 必须：`Ocp-Apim-Subscription-Key` 或 Bearer/Entra，需区域/资源 | 未测试 | 多语言 | 按 API 限制 | 按订阅配额 | 支持，但属官方 API | Microsoft 条款 | 需 Azure 资源 | 后续 BYOK/官方 API 选项，不满足免密钥 P0 | NOT RUN |
| Chrome 内置 Translator API | https://developer.chrome.com/docs/ai/translator-api（2026-12-31） | Chrome 内置本地能力；模型首次使用下载 | 免费（随浏览器） | 无需 API Key；需支持浏览器/硬件/存储；下载需用户激活 | 非跨域 HTTP API | 支持语言包 | 按浏览器限制 | 设备资源/下载策略限制 | 浏览器内置，非第三方直连 | 模型随浏览器/Google 基础设施下载；翻译在客户端执行（文档称 client-side） | Chrome 平台条款 | 取决于设备硬件/语言包；仅 Chrome 桌面 138+（Android 161+） | 检测到 `Translator=function`，`availability(en→zh)=downloadable`；**未创建/未下载/未验证译文** |
| LibreTranslate 官方托管 | https://libretranslate.com/（2026-12-31） | 官方托管站 | 页面提供 Get API Key | 官方托管需要 API Key | `/translate` 响应包含 CORS 头，但需 key | 多语言（/languages 200） | 按服务 | 按 key | 开源可自托管 | 托管服务条款未进一步核查；自托管数据留本地 | 需 API key | 官方托管非免密钥；自托管属本地类别 | 空 POST 返回 400 要求 API key；未翻译 |
| DeepL API | https://www.deepl.com/en/pro-api（2026-12-31） | 官方 API | 页面提供 Free API Key 注册 | 需账户/API key（BYOK） | 未测试 | 多语言 | 按套餐 | 按套餐 | 支持，但需 key | DeepL 条款 | 需 key | 不满足免密钥 P0 | NOT RUN |
| 非官方 Google/网页翻译端点、Lingva 等 | — | 未找到明确授权，部分为抓取/反向代理；不采用 | — | — | — | — | — | — | — | 条款与稳定性不明 | 禁止规避/未授权接口 | 不得依赖 | 未请求（合规排除） |
| 免费在线 LLM（Gemini / Groq / OpenRouter 抽查） | https://ai.google.dev/gemini-api/docs/api-key ; https://console.groq.com/docs/quickstart ; https://openrouter.ai/docs/quickstart（2026-12-31） | 官方开发者 API | 有免费层但需账号/密钥；未调用 | 需 API key | 未测试 | 多语言 | 按模型 | 按账号限流 | 支持，但需 key | 各服务条款 | 需 key | 未发现免密钥授权公共 LLM | NOT RUN（无免密钥候选） |
| 浏览器内置 TTS `speechSynthesis` | MDN Web Speech API（2026-12-31 参考） | 浏览器能力，非第三方直连 | 免费 | 无 | N/A | 取决于系统/浏览器语音 | 取决于实现 | 取决于实现 | 本地/浏览器 | 部分实现可能使用网络语音；未验证 | N/A | 未验证真实语音/听感；不可替代 P0 | 干净 Chromium 探测 `speechSynthesis=object`、voices=0；未发声 |
| 浏览器内置 ASR `SpeechRecognition` | MDN Web Speech API（2026-12-31 参考） | 浏览器能力 | 免费 | 无 | N/A | 取决于实现 | 取决于实现 | 取决于实现 | 浏览器 | Chrome 等实现可能上传音频到浏览器厂商服务；未验证 | N/A | 未做真实音频识别/隐私验证 | Chromium 探测 `webkitSpeechRecognition=function`；未录音/未识别 |
| 本地/自托管（LibreTranslate/Argos、Piper、Whisper、transformers.js 等） | 各项目开源仓库/文档未逐一实测 | 开源模型/服务，本地计算 | 免费但需设备/模型/安装 | 无云密钥 | 本地 | 取决于模型 | 取决于设备 | 本地资源 | 本地 | 数据留本机 | 各自许可证 | 属本地类别，不能替代免费客户端直连 P0 | NOT RUN |

## 3. 真实浏览器直连探针

脚本：`scripts/direct-probe.mjs`

- 默认离线：直接执行输出 `{"status":"NOT RUN",...}`，不启动浏览器、不发起网络请求。
- 显式开启：`GF_DIRECT_PROBE=1 node scripts/direct-probe.mjs`
- 环境：Raspberry Pi 5、Node 24.24.0、`/usr/bin/chromium` Chromium 156.0.8078.159、干净全新 `browser.newContext({serviceWorkers:'block'})`、本地来源 `http://127.0.0.1:<临时端口>`、目标域 `api.mymemory.translated.net`、`credentials:'omit'`、无 Authorization/API Key、仅固定原创公开样例。
- 请求：`fetch('https://api.mymemory.translated.net/get?q=...&langpair=en|zh-CN', {mode:'cors', credentials:'omit'})`。

### 3.1 实测结果（2026-12-31T10:28:59Z 开始）

| 编号 | 方向 | 章节 | 原文 | 字符/字节 | HTTP | fetch type | 耗时 ms | 浏览器读取译文 |
|---|---|---|---|---|---:|---|---|---:|---|
| en-zh-short | en→zh-CN | — | The rain stopped before dawn. | 29 / 29 | 200 | cors | 632.1 | 雨在黎明前停了。 |
| zh-en-short | zh-CN→en | — | 雨在黎明前停了。 | 8 / 24 | 200 | cors | 438.8 | The rain stopped before dawn. |
| ch1-s1 | en→zh-CN | chapter-1 | A small boat left the quiet harbor. | 35 / 35 | 200 | cors | 548.5 | 一艘小船离开了宁静的港湾。 |
| ch1-s2 | en→zh-CN | chapter-1 | The lanterns glowed on the water. | 33 / 33 | 200 | cors | 689.3 | 灯笼在水面上闪耀着光芒。 |
| ch2-s1 | en→zh-CN | chapter-2 | By noon the wind turned west. | 29 / 29 | 200 | cors | 549.6 | 到中午时分，风向转为西风。 |
| ch2-s2 | en→zh-CN | chapter-2 | The crew folded the sails and smiled. | 37 / 37 | 200 | cors | 535.2 | 船员们收起帆，露出了笑容。 |

汇总：请求 6，完成 6，总字符 171，总 UTF-8 字节 187，预计费用 0（匿名免费额度内），`quotaFinished=false`、`responseStatus=200`。人工语言质量抽查 NOT RUN（以上译文仅作技术连通证据）。

补充 curl 对照（无浏览器 CORS 语义）：`GET https://api.mymemory.translated.net/get?q=雨在黎明前停了。&langpair=zh-CN|en` 返回 HTTP 200、1.013 s、`access-control-allow-origin: *`、`content-type: application/json`，译文可读；响应头还出现未在文档说明的 `retry-after: 48651`（首次探查为 49493）。浏览器 `fetch` 无法读取该头（未暴露）。不据此推断配额重置规则。

### 3.2 浏览器内置能力探测（同一干净上下文，仅特性检测）

- `Translator`: `function`；`Translator.availability({sourceLanguage:'en', targetLanguage:'zh'})` → `downloadable`。
- `LanguageDetector`: `function`。
- `speechSynthesis`: `object`；`getVoices().length` → 0（headless 无语音）。
- `webkitSpeechRecognition`: `function`。
- 未下载语言包、未创建 Translator、未播放/录音；均不作为功能通过证据。

### 3.3 长文估算

按每日 5,000 匿名字符：500,000 字符单向至少需要 100 个配额日，尚未包含重试、上下文和双向需求。此外 MyMemory 条款禁止一次翻译超过一个段落。**整书真实任务未执行，D03 长文门禁 BLOCKED。**

## 4. 本地模拟覆盖（离线、单 worker）

`tests/direct.test.ts` 11 项全部通过（见 `PHASE_II_0.md`）：

- 分段：中英文句界、中文标点、连续句子、引号、换行保留全部字符；超 500 UTF-8 字节单句返回 `SEGMENT_EXCEEDS_LIMIT`，不截断字符。
- 适配器：MyMemory URL/查询参数/无凭据头；响应 200/403/非 JSON/quotaFinished/空译文/警告文本/服务错误分类。
- 运行：成功写入持久化回调且重复执行跳过已完成段；配额预检零请求；429 `Retry-After` 等待后成功；超长等待暂停并记录 `resumeAfterMs`；有限重试后暂停；断网失败后恢复只补缺口、不重复落库；取消保留已完成段；授权撤销/过期/字段越权阻止后续请求；付费/未知成本配置默认阻止；不安全/映射错误端点、凭据头、超长片段、500/402/403/空响应失败分类。
- 模拟双章长篇（40 段）：429 + 断网后恢复全部完成且每段仅持久化一次；90 段超 5000 字符批次预检直接拒绝且 0 请求。此结果为模拟传输，不代表真实供应商长文通过。

## 5. D01–D07 分项状态

| 条目 | 状态 | 证据与边界 |
|---|---|---|
| D01 授权 | **部分 / 长文 BLOCKED** | MyMemory 官方文档与条款允许机器 API 访问但不许一次多段落、不许转售/绕限；已用单句公开样例验证。商业集成/整书自动批量未获明确授权，长文门禁保持 BLOCKED。Google/Microsoft/DeepL 需密钥，非免密钥。 |
| D02 传输 | **PASS（仅 MyMemory 短句）** | 干净 Chromium 156、本地来源、无凭据、6/6 可读取译文、记录域/状态/大小/耗时；失败路径（429、空译文、语言错误、HTTP 错误）由 `direct.test.ts` 模拟覆盖；未触发真实 CORS 失败（该服务返回 `*`）；浏览器原生翻译仅 availability 检测。 |
| D03 真实任务 | **部分 / 长文 BLOCKED** | 真实双章原创短样 6/6 完成（171 字符），预算费用 0；真实长篇、跨日等待、人工专名/寓意抽查 NOT RUN；条款禁止多段落请求且 500k 字符需 ≥100 配额日。 |
| D04 配额与恢复 | **模拟 PASS；真实限额/跨日 NOT RUN** | 按字符/字节预检、UTF-8 不截断、429 等待与有限重试、暂停/恢复缺口、无重复落库、无自动付费均模拟验证；未故意耗尽公共配额，未执行真实跨日恢复。 |
| D05 隐私 | **PASS（控制逻辑）；风险已记录** | 未授权时 0 请求、授权限定书/语言/范围/字段/目的/接收方/有效期，撤销/过期阻止新请求；GET 将文本放入 URL；MyMemory 条款声明长期保存片段并与外部 MT 合作方共享，因此私人内容默认禁止进入此通道（探针仅固定公开原创样例）；账户 API/同步未涉及正文；`tests/client-first.test.ts` 通过。 |
| D06 播放隔离 | **纯逻辑 PASS；产品链路待 II-1C** | `planInvalidation({kind:'playback_profile'})` 零失效/零生成调用；`reuseKey` 拒绝播放字段；直连编排与播放器无耦合。真实产品界面集成未实现。 |
| D07 产品链路 | **NOT RUN** | 服务中心选择、授权界面、导入、进度、重试、保存、关闭重开、播放、离线复用属于 II-1C；本阶段仅纯逻辑与开发探针。 |

## 6. 失败、中断与修复记录

- Playwright 默认路径 `~/.cache/ms-playwright/...` 不存在；本轮使用 `/usr/bin/chromium`（156.0.8078.159）成功，探针脚本支持 `GF_BROWSER_EXECUTABLE` 并在 `/usr/bin/chromium` 存在时回退。
- 首次在 `/tmp` 运行浏览器检测脚本因无法解析 `@playwright/test` 失败；改为仓库内 `scripts/direct-probe.mjs` 后成功。
- 文档抓取文件名中的 URL 归一化曾导致一次读取路径不匹配，重新列出并解析后确认内容。
- 分段函数首版丢弃纯空白块导致拼接不等于原文；修正为空白并入相邻句，测试通过。
- 模拟长篇测试首版失败条件未持续离线、批次字符数不足 5000、缺少授权范围；修正测试夹具后 11 项通过。
- LibreTranslate 托管站空请求返回 400 要求 API key；未发送用户文本。
- 实际费用：0 元（未调用付费服务）；开发模型费用以所有者账户实际账单为准，本环境无账单数据。

## 7. 复现命令

```sh
# 离线默认（不发起网络请求）
node scripts/direct-probe.mjs

# 显式开启真实公开样例探针（仅固定原创样例，无凭据）
GF_DIRECT_PROBE=1 node scripts/direct-probe.mjs

# 单元与模拟恢复/限额测试
npm test -- --maxWorkers=1
```

## 8. 后续建议（II-1C 之前，不自行进入）

- 若继续推进免费客户端直连，需要所有者决定是否就 MyMemory 商业/长文本集成取得明确书面许可，或引入经授权的其他免密钥候选；在此之前保持长文门禁 BLOCKED。
- 浏览器原生翻译应在有真实语言包下载与用户激活的设备上单独验收，记录下载体积、离线可用性、语言对覆盖与隐私条款；不能替代 P0。
- II-1C 需补齐 D05/D07 真实产品链路与 D04 真实 429/跨日恢复证据。
- 阶段结束时保持 II-1B、Phase III 与公网部署未启动。
