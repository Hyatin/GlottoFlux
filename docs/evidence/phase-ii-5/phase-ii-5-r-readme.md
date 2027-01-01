# Phase II-5-R / II-5A / II-6.0 交付索引

1. `PHASE_II_5_R_FIX_REPORT.md`：TR-R01–TR-R07 修复报告。
2. `TR_R_BASELINE_REPRODUCTIONS.md`：TR-R01–TR-R07 原始缺陷/复现记录（脱敏）。
3. ADR：`docs/adr/0037-translation-lifecycle-ownership-authorization.md`、`docs/adr/0038-cross-language-alignment.md`、`docs/adr/0036-progressive-production-tts.md`。
4. `STORAGE_GOVERNANCE_PERFORMANCE.md`：长篇存储治理与性能/口径对照（`translation-perf-r5.json`、`ui-build-perf-r5.json`）。
5. `ALIGNMENT_ARCHITECTURE_AND_ALGORITHM.md`：Phase II-5A 跨语言版本对齐完整架构、复杂度与算法。
6. `ALIGNMENT_SYNTHETIC_ACCURACY.md`：人工标注合成夹具准确率报告。
7. `PRIVATE_EPUB_ANONYMOUS_ACCEPTANCE.md` + `private-epub-anonymous-summary.json`：真实私人 EPUB（Private-ZH/Private-EN）匿名规模与资源验收；详细私人生成结果只留在被忽略的 `private-fixtures/`。
8. `ALIGNMENT_WORKSPACE_REPORT.md` + `alignment-regression/` + `MANUAL_ALIGNMENT_GUIDE.md`：双语关联工作区合成截图/验收与人工验收手册。
9. `docs/PHASE_II_6_0_SPECIFICATION.md`：Phase II-6.0 渐进式内容生产及 TTS 架构规范（设计冻结，不实施批量 TTS）。
10. `reliability-regression/results.json`、`r5-translation-regression/results.json`、`translation-sources-r5/results.json`：真实 Chromium 可靠性、翻译与来源/权限/预算验收结果。
11. 总体文档更新：`docs/SYSTEM_ARCHITECTURE.md`、`docs/DATA_CONTRACTS.md`、`docs/ACCEPTANCE_CRITERIA.md`、`docs/IMPLEMENTATION_PLAN.md`、`docs/adr/DECISIONS.md`。
12. 私人处理记录：见 `docs/evidence/phase-ii-5/PRIVATE_EPUB_ANONYMOUS_ACCEPTANCE.md`；私人目录保护于 `.git/info/exclude`，Vite `server.fs.deny` 同时阻止访问。
