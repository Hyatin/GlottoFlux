# Phase II-4-R 真实本地识别质量报告（Whisper Tiny 实验性）

- 运行时：既有隔离本地 whisper.cpp `v1.5.5` + `ggml-tiny.bin`（74.09MiB，MIT；**本轮未下载任何新模型**）。
- 脚本与原始结果：`scripts/asr-quality-probe.mjs` PASS（`docs/evidence/asr/phase-ii-4r/quality-probe.json`，11 个样本，含真实资源守卫检查）；合成语音由本机 `espeak-ng` 生成，**非真人朗读**。
- **真人朗读样本：NOT RUN**（环境无合法真人录音夹具）；不得将本报告合成结果外推为真人识别准确率。
- 所有结果：`timingTrust='asr_inferred'`、`trustedAlignment=false`、段级 `segment` 粒度；中文 tiny 模型质量明显不足，**实验性质**已写入 `docs/evidence/asr/CAPABILITY_MATRIX.md` 与工作区服务说明（本地 ASR 服务提示）。

## 规范化规则

- 英文 WER：小写、保留撇号、标点/符号转空格、压缩空白；`WER = Levenshtein(words) / 参考词数`。
- 中文 CER：移除 Unicode 标点/符号/空白，仅统计 CJK 字符；`CER = Levenshtein(chars) / 参考字符数`。
- 可选繁简统一 CER：项目有限繁→简表折叠后重新计算（不是完整 OpenCC）；原始 CER 与折叠 CER 分列。
- 可选数字过滤：对参考/假设移除 `[0-9]+` 后另报（`en-numbers` 样本并列）。

## 样本结果（真实本地合成语料）

| 样本 | 时长 | 耗时 | RTF | 峰值 RSS | 原始指标 | 可选指标 | 时间戳超界 |
|---|---:|---:|---:|---:|---|---|---|
| en-novel-continuous | 11.87s | 4.85s | 0.409 | 308.0MB | WER **0.0345** | 数字过滤 0.0345 | 0 段 / 0ms |
| en-dialogue-names | 8.04s | 3.52s | 0.437 | 304.7MB | WER **0.4706** | 0.4706 | 0 / 0ms |
| en-numbers | 7.46s | 3.21s | 0.431 | 306.3MB | WER **0.7143** | 数字过滤 0.9091 | 0 / 0ms |
| en-repeated-dialogue | 6.79s | 2.49s | 0.366 | 307.5MB | WER **0.0000** | 0 | 0 / 0ms |
| en-mixed-names-places | 6.41s | 2.85s | 0.444 | 308.3MB | WER **0.7692** | 0.7692 | 0 / 0ms |
| zh-novel-continuous | 15.64s | 18.75s | 1.199 | 315.2MB | CER **0.9048** | 繁简折叠 CER **0.8095** | **1 段 / 14,365ms 超界** |
| zh-dialogue-repeated | 7.49s | 16.32s | 2.179 | 312.6MB | CER **0.5294** | 繁简折叠 CER **0.4118** | 0 / 0ms |
| zh-en-mixed | 6.05s | 12.91s | 2.134 | 313.0MB | CER **1.0000** | 1.0000 | 0 / 0ms |
| en-multi-source（两段+700ms 静音） | 7.26s | 2.65s | 0.366 | 310.9MB | WER **0.2727** | 0.2727 | 1 段 / 22ms 超界 |
| silence-3s | 3.0s | 4ms | 0.001 | — | `noSpeech=true`、空文本、energyRms 0 | — | 0 |
| noise-low-energy-2s | 2.0s | 3ms | 0.002 | — | `noSpeech=true`、空文本、energyRms 0.000217 | — | 0 |

- 所有报告的段级时间均为推测媒体时间；`zh-novel-continuous` 出现段末尾 30,000ms 超出 15,635ms 音频（最大超界 14,365ms），`en-multi-source` 超出 22ms；这些超界时间**不可**直接作为可信切片/语义对齐，必须人工复核。
- 观察结论（仅限本机合成语料）：英文清晰连续朗读 WER 较低（约 3–8%），但对话/数字/混合专名样本 WER 显著升高（47–77%）；中文 CER 0.41–1.00 且耗时 RTF 0.38–2.18，质量明显不足。Whisper Tiny 在本轮仅用于验证本地适配器与工程链路；不能作为平台默认算力或通用准确率承诺。
- 基线延续：上一轮英文/中文短样本 WER/CER 证据仍保留于 `docs/evidence/asr/real-local-probe.json` 与 `docs/evidence/PHASE_II_4.md`。
