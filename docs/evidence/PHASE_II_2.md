# Phase II-2 实施证据 · 文本导入与本地内容工作区

- 分支：`phase-ii/content-and-direct-services`
- 日期：2026-12-31
- 前序：Phase II-1C-R 修复（提交 `c4c893b`，详见 [PHASE_II_1C_R](PHASE_II_1C_R.md)）；II-2 提交见 Git 历史与最终交付报告。
- 范围：II-2.0–II-2.5 可执行范围。未进入 II-3、Phase III；未合并 main、未 force push、未部署；未调用真实外部/付费 AI 服务；未使用真实用户密钥。

## 1. 总体结论

- 已实现用户无需注册、API Key 或联网模型即可使用的本地文本导入、章节管理、本地切句、双语结构对齐与人工修正、私人书库、窗口化阅读、备份导出/重导入与版本关联。
- 复用既有内容模型语义（源/原文/清理/人工修订/目标全文/母语全文/Representation/对齐/能力），未改造 `packages/core` 调度核心；既有 `.gflux` 私人书库与播放宿主保持单实例与回归兼容。
- 全量自动化测试：**26 文件 / 352 项通过**（原有 338 项 + `tests/text-import.test.ts` 14 项；另有 II-1C-R 的 27 项回归已包含）。
- 真实 Chromium 文本验收：`npm run test:text` **32 项 PASS、11 张截图**（`docs/evidence/text2/`），覆盖真实 IndexedDB、真实 Web Worker、桌面/移动/明暗/中英/键盘、原 F-B 播放期间导入与阅读、账户/游客隔离、隐私哨兵零泄漏、quota 原子回滚、离线 SPA 重开已有书、大文本导入。
- 性能：`npm run test:text-perf` PASS，100k/1M/5M/10M 中文字符、1M 英文、大量短章节、单超长章节全部在资源保护阈值内完成（见第 5 节）。
- 保持 blocking/NOT RUN 项在第 7 节明确记录：真实 AI 翻译/语音/ASR、完整音频导入、社区后台、离线冷刷新 app shell、DRM 处理、真实外部供应商调用均未实施或 BLOCKED；免费客户端直连 P0 仍 BLOCKED。

## 2. 实现与文件

| 模块 | 路径 | 内容 |
|---|---|---|
| 纯文本领域 | `packages/application/src/text-content.ts` | 编码检测（UTF-8/BOM、UTF-16 LE/BE、GB18030/GBK、Big5；自动+手动；不确定标记）；清理选项；章节识别/手动边界/拆分/合并/排序/忽略/恢复；本地切句器（中英标点、引号、缩写、小数、省略号、混排、偏移保留）；窗口切句；双语交替/两文件解析与结构性 pending 对齐；确认/解除/合并/拆分/重关联；最小变更范围与重叠失效；无 DRM EPUB 解析（ZIP central directory/inflate、spine/OPF/nav/封面、大小/路径/条目/DRM 拒绝、脚本/外链剔除）；内容 SHA-256 身份；`prepareTextImport` 纯导入管道 |
| 本地存储 | `apps/web/src/text-store.ts` | per-owner `GlottoFlux.texts.<owner|guest>`；`books`/`chapters`/`originals`/`positions`；单事务原子导入、quota 映射与回滚；按需章节/原始文本/位置；小位置记录保存；文本编辑（保留原始、最小范围对齐失效、revision）；对齐保存；备份导出/导入；重复哈希查询；`eraseTextData` |
| Web Worker | `apps/web/src/text-worker.ts` | 真实独立 Worker 解析 TXT/粘贴/EPUB/多文件/双语并回报进度阶段；Vite 输出独立 worker chunk（约 23.96 kB） |
| 界面 | `apps/web/src/text-workspace.tsx` / `text-workspace.css` | 文本书库（封面/元数据/章节/进度/能力/本地/版本/时间）、导入模式标签、拖放/多文件排序、Worker 进度/取消/错误/重试、编码/清理/章节预览与人工调整、重复识别与版本关联、阅读器窗口化/章节跳转/位置恢复、双语对照、高级对齐管理、章节文本编辑/恢复原文、备份/删除/版本关联；明暗/中英/移动/键盘 |
| 宿主接入 | `apps/web/src/blue.tsx`、`apps/web/src/player.tsx`、`apps/web/src/cloud.ts` | 新导航 `#texts` 文本工作区；首页/私人书库入口；视图切换不重建/不暂停播放宿主；只读标签页可用本地文本 UI；账户删除清理文本分区（`eraseTextData`） |
| 测试 | `tests/text-import.test.ts` | 14 项：编码/不确定标记/清理恢复/章节保守与编辑/切句/窗口/双语对齐与人工修正/变更范围/导入管道/重复哈希/EPUB 提取与安全拒绝 |
| 验收脚本 | `scripts/text-accept.mjs`（`npm run test:text`） | 真实 Chromium 文本导入回归（32 项检查、11 张截图） |
| 性能脚本 | `scripts/text-perf.mjs`（`npm run test:text-perf`） | 真实长篇规模纯逻辑性能、内存/堆/资源守卫记录（`docs/evidence/text2/perf.json`） |

## 3. 页面与交互路径

1. 首页/私人书库 → 点击「导入文本小说 / 导入/阅读本地文本小说」或侧栏「文本工作区」。
2. 点击「导入书籍」→ 选择来源类型：TXT/EPUB 文件、粘贴纯文本、多个 TXT（按章节）、已有双语文本、两份独立语言文件。
3. 选择文件（点击或桌面拖放）/粘贴；填写或解析后修改书名/作者、目标/母语语言、编码、章节识别方式、清理选项；点击「解析并预览」；Worker 展示进度，可「取消解析」；失败显示原因与「重试」。
4. 预览：来源/编码/章节/字符/能力/警告；编码不确定时阻止确认直到手动选择编码重新解析；重复内容显示已有书并可打开或勾选「关联为已有书的新版本」；章节可改名/上移下移/拆分/合并/忽略/恢复原始文本。
5. 确认导入 → 本地书库卡片；打开阅读 → 章节下拉/上一章下一章/窗口上一组下一组/句子定位；纯文本能力可用、音频未生成不可播放、翻页不增加收听时间；高级设置可编辑本章文本（保留原始、显示失效对齐数）、查看并进行双语对齐确认/解除/合并/拆分/重新关联。
6. 书库可导出本地 JSON 备份、删除、导入备份；浏览器刷新后恢复书籍与阅读位置。

## 4. 真实 Chromium 验收（`npm run test:text`）

- 浏览器：Chromium **156.0.8078.159**；脚本 `scripts/text-accept.mjs`；证据 `docs/evidence/text2/results.json` 与截图。
- 32 项检查 PASS，覆盖：
  - 原 F-B `.gflux` 播放启动；进入/离开 `#texts`、导入、阅读、章节/窗口/句子操作后仍 `playing`；最终重复导航单 `mounts=1`、`controllers=1`、`closed=0`、`unmounts=0`。
  - 首页入口、空书库、真实 Web Worker 解析（`__gfTextAudit.workerUsed=true`）、预览、拆分/合并/忽略/改名/恢复原始、确认导入。
  - TXT 书库元数据/能力/无假音频/本地标签/进度；键盘 Enter 打开阅读；章节切换与句子点击保存 112 bytes 阅读位置；刷新/离线 SPA 重开章节与位置恢复；书库进度显示。
  - 备份导出/删除/导入恢复；重复内容检测；关联为新版本（v2 保留旧版）。
  - 双语导入：结构对齐待确认；阅读双语对照；高级对齐确认/合并/拆分/解除/重新关联；人工修订只失效重叠并对齐提示、原始文本可载入保留。
  - 暗色/英文切换；390×844 移动书库与阅读器无横向溢出。
  - GBK/GB18030 文件自动检测预览不出现乱码；损坏 EPUB 明确错误+重试；多 TXT 排序；EPUB spine/TOC/本地封面解析且脚本/外部资源被剥离。
  - 300k 中文字符大文本：Worker 导入并存储 486ms；逻辑存储约 1.76 MiB（`navigator.storage.estimate` 增量 48 KiB——该 API 在本 Chromium 粒度/延迟较大，故同时记录逻辑 IDB 字节）；首次打开 88ms；跳转第 21 章 33ms；连续 12 个窗口后 JS heap 仅波动约 +1.2 MiB（无持续线性增长）；冷刷新恢复 98ms；阅读位置 113 bytes。
  - 隐私哨兵（文件名/正文/章节标题/作者/封面元数据/母语译文）：仅存在于本地 `GlottoFlux.texts.guest`；网络 URL/body、Web storage、Outbox、播放 session、console、API 请求均无；游客导入阅读期间 0 次 `/api/` 请求、0 第三方请求。
  - IndexedDB quota 故障注入（真实浏览器 `IDBObjectStore.put` 抛出 `QuotaExceededError`）：显示明确错误；books/chapters/originals 计数与故障前完全一致（事务原子回滚，无部分书/章节）。
  - 本地测试 API 注册/登录账户：账户文本分区初始为空；导入后账户与游客文本 IDB 完全隔离；账户导出 JSON 无哨兵；删除账户后 `GlottoFlux.texts.<account>` 被删除、游客库保留；服务端日志与临时 SQLite 文件无哨兵。
- 截图（`docs/evidence/text2/`，11 张）：
  1. `01-text-library-empty.jpg`
  2. `02-text-import-preview.jpg`
  3. `03-text-library.jpg`
  4. `04-text-reader.jpg`
  5. `05-text-duplicate-version.jpg`
  6. `06-text-bilingual-alignment.jpg`
  7. `07-text-dark.jpg`
  8. `08-text-english.jpg`
  9. `09-text-mobile-library.jpg`
  10. `10-text-mobile-reader.jpg`
  11. `11-text-import-error.jpg`
- 网络：共 80 次请求，全部 `http://127.0.0.1:4298`（静态应用资源/原有公开 F-B fixture/本地 API 代理）；第三方请求 0；客户端导入阅读默认不调用 API（账户流程另行显式注册/导出/删除）。

## 5. 长篇性能与资源（`npm run test:text-perf`，`docs/evidence/text2/perf.json`）

运行环境：Node v24.24.0 linux arm64（树莓派 5）；同一资源守卫阈值（MemAvailable >1 GiB、温度 <75°C、磁盘空闲 >5 GiB、swap 增量 ≤512 页）全程未触发（`guard.triggered=false`）。

| 用例 | 输入字符 | 识别章节 | 导入/准备 ms | 首个可读窗口 ms | 峰值 RSS MiB | 峰值 JS Heap MiB |
|---|---:|---:|---:|---:|---:|---:|
| 中文 10 万（章节） | 100,000 | 25 | 17 | 18 | 102.0 | 13.3 |
| 中文 100 万（章节） | 1,000,000 | 250 | 25 | 26 | 113.9 | 19.2 |
| 英文 100 万（章节） | 1,000,000 | 199 | 34 | 36 | 128.8 | 15.4 |
| 大量短章节（约 1500 章） | 150,001 | 1497 | 7 | 7 | 125.8 | 14.3 |
| 单个 100 万字超长章节 | 1,000,000 | 1 | 19 | 19 | 128.7 | 15.4 |
| 中文 500 万 | 5,000,000 | 984 | 122 | 122 | 193.6 | 50.1 |
| 中文 1000 万 | 10,000,000 | 1967 | 240 | 241 | 277.5 | 107.8 |

- 边界用例：非法编码标记 `uncertain`；损坏 EPUB 拒绝 `CORRUPT_EPUB_EOCD`。
- 浏览器实测：300k 中文导入/存储 486ms、首次可读 88ms、跳章 33ms、冷恢复 98ms、12 窗口后 heap 波动约 +1.2 MiB（有界，记录于结果）；阅读位置 112–113 bytes。
- 说明：Node 性能脚本验证纯解析/章节/首窗切句的导入时间、首次可读与 RSS/heap；浏览器实测验证真实 IndexedDB 存储、跳章、冷/热恢复与窗口滚动趋势。1000 万字符的完整浏览器 IndexedDB/阅读未单独运行（列为 NOT RUN；如触发资源守卫将 BLOCKED 而不降低阈值）。

## 6. 隐私与账户专项

- `report.privacy`：`localTextContainsMarkers=true`；`networkMarkerLeak=false`、`webStorageMarkerLeak=false`、`outboxMarkerLeak=false`、`sessionsMarkerLeak=false`、`apiCallsDuringGuestImport=0`、`thirdPartyRequests=0`。
- `report.account`：`registered=true`、`isolated=true`、`exportNoMarkers=true`、`deletionErasedTextDb=true`、`sqliteNoMarkers=true`。
- 服务端 SQLite 临时文件字节扫描无任何哨兵；服务端/静态服务器请求日志无哨兵；账户导出下载 JSON 无哨兵；Outbox/session 无哨兵。
- 免费客户端直连 P0 仍 **BLOCKED**；本阶段未发起真实 DeepSeek/MiMo/Google/Microsoft/OpenAI/MyMemory 调用；未使用任何真实密钥。

## 7. 限制、失败与未运行项

- **失败与修复记录**：首次文本验收曾因 Worker 消息未包含 files 字段导致解析失败（已修复并复测）；章节标题断言曾误读预览 `<input>` 文本（修正测试）；原始文本载入异步竞态（修复 UI 等待）；EPUB 封面测试夹具 manifest 路径与标记路径不一致（修正夹具）；重复/对齐计数断言与旧状态（修正）。
- **离线**：SPA 内已有页面离线（`context.setOffline(true)`）打开/阅读本地书、恢复位置通过且零网络；**离线冷刷新应用壳 NOT RUN**（无 Service Worker/PWA 离线缓存）。列入后续独立工作。
- **真实 AI/音频**：无自动翻译/TTS/ASR/语音识别/语音合成/时间对齐执行；不伪造音频或播放能力；AI 服务中心入口仅手动导航，不自动发送文本。真实外部供应商调用本轮为 0；免费直连 P0 仍 BLOCKED。
- **EPUB/格式**：仅无 DRM EPUB；不执行 JavaScript、不加载外部图片/样式/字体；封面仅本地 ≤512 KiB 存为 data URL，超过仅保存元数据；复杂排版/脚注/表格降级为纯文本段落；不处理 DRM 绕过；不解析 MOBI/AZW/PDF。
- **浏览器存储**：IndexedDB quota 注入回滚已验证；`navigator.storage.estimate()` 在 headless Chromium 对 IDB 增量粒度/延迟较大（48 KiB），同时记录逻辑存储字节（约 1.76 MiB）；真实磁盘占用以 IndexedDB 实际存储为准。
- **性能规模**：Node 性能验证至 10M 中文字符；浏览器规模验证至 300k 中文字符导入/存储/阅读/冷恢复；10M 字符浏览器完整存储/阅读 NOT RUN；资源保护阈值未降低。
- **人工听感/视觉质量**：真实书籍排版、复杂双语段落人工确认质量需所有者按 `OWNER_VALIDATION_II_2.md` 检查；自动结构对齐明确为未确认，不等同语义质量。
- **Playwright 无真实设备**：390×844 为视口模拟；未验证真实手机触摸/输入法/文件选择器行为。

## 8. 相关文档

- [ADR-029](adr/0029-local-text-workspace.md)
- [PHASE_II_2_SPECIFICATION](../PHASE_II_2_SPECIFICATION.md)
- [OWNER_VALIDATION_II_2](../OWNER_VALIDATION_II_2.md)
- [PHASE_II_1C_R](PHASE_II_1C_R.md)
