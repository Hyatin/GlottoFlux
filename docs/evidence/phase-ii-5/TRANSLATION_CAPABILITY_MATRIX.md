# 翻译服务能力矩阵（Phase II-5 / 本轮）

| 提供者/路径 | 类型与数据流 | 本轮授权 | 代码/适配器 | 实测状态 | 说明 |
| --- | --- | --- | --- | --- | --- |
| 回环本地翻译协议 `glottoflux-local-translation` | 本机回环 HTTP (`POST /translate`, `GET /health`) | 允许（回环） | `createLocalTranslationServiceAdapter` | PASS（隔离模拟器协议/工作区） | 结构化/纯文本；拒绝非回环；本轮无真实翻译模型，模拟输出明确 [MOCK] |
| 隔离回环模拟器 `scripts/translation-mock-server.mjs` | 仅 127.0.0.1 | 允许（测试） | mock server + 验收脚本 | PASS | 15+ 失败场景、乱序、429/超时/中断、chat 兼容 |
| 用户自选本地模型/服务（OpenAI 兼容回环） | 本机回环 | 允许（回环） | 既有 chat-like 适配器 + 结构化分支 | PASS（协议/模拟） | 本轮不下载额外大模型 |
| 已导入已有译文 | 本机 TXT/JSON | 允许 | 工作区导入、`imported_translation` 层 | PASS（浏览器） | 不覆盖已有译文 |
| 浏览器原生翻译 | 浏览器本地 | 架构允许，未调用真实 | 既有 browser-native 适配器 | BLOCKED / 未配置 | 无可用语言包/未在浏览器执行真实翻译 |
| 真实本地翻译模型/运行时（LibreTranslate/Argos/Transformers 等） | 本机 | 允许探测，但不下载大模型 | 探测记录 `real-local-translation-probe.txt` | BLOCKED | 系统无运行时/模型/依赖；诚实 BLOCKED，不伪造 |
| 用户 BYOK / OpenAI 兼容远端 | 外部供应商 | 本轮禁止 | 既有适配器 + consent/凭据/费用守卫 | NOT RUN / 门外 | 只做回环模拟与授权/撤销/预算门禁验证 |
| 授权客户端直连免费服务（MyMemory 等） | 外部免费 | 本轮禁止 | 既有适配器 | BLOCKED（D03–D07） | 真实外发授权为零 |
| 自托管远端 LibreTranslate | 外部/自托管 | 本轮禁止真实外发 | 既有适配器 | NOT RUN / BLOCKED | 仅回环模拟协议验证 |
| 未来平台托管 | 服务端 | 禁止建设 | 仅兼容架构 | NOT RUN | 不建集中后端 |
| 批量 TTS / 社区 / 商业化 / Phase III | — | 禁止 | — | NOT RUN | 未开始 |
