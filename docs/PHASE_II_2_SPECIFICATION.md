# Phase II-2 规范 · 文本导入与本地内容工作区

- 状态：实现完成（2026-12-31），证据见 [PHASE_II_2](evidence/PHASE_II_2.md)
- 关联：[ADR-029](adr/0029-local-text-workspace.md)、[CONTENT_SOURCES](CONTENT_SOURCES.md)、[ADR-019](adr/0019-client-first.md)
- 范围：II-2.0–II-2.5，本地 TXT/EPUB/粘贴/多 TXT/双语导入、章节整理、本地切句、双语对齐、私人阅读、备份与版本关联、长篇性能与隐私专项。

## 1. 范围与边界

用户无需注册、无需 API Key、无需联网调用模型，即可导入自己的小说并管理、阅读本地内容。文本、章节、文件名、作者、封面数据、双语译文与阅读位置默认只保存在本机设备；服务端继续只承担账户、设置、有界状态戳、累计统计与同步，不接收私人正文。

明确排除本阶段：完整音频导入/播放器重构、社区后台与分享、真实 ASR/TTS/翻译/自动对齐执行、付费/外部服务调用、DRM 绕过、离线 PWA 应用壳（无 Service Worker；离线重新打开页面的冷刷新未实现，SPA 内离线重开已有书已实现并记录边界）。

## 2. 内容模型映射（复用既有契约）

| 现有概念 | 本地文本工作区映射 |
|---|---|
| 原始导入文件 | `books.sourceFormat/fileNames/warnings` + 本地 worker 解析源；不上传 |
| 原始文本 | `originals` store（`targetOriginal` / `nativeOriginal`），保留可恢复来源 |
| 清理后文本 | 导入预览/章节 `targetText`（清理选项显式、可恢复） |
| 人工修订文本 | `updateChapterText` 更新 `chapters.targetText`，保留 `originals`，递增 `revision` |
| 目标语言全文 | `chapters.targetText`（`Representation role=target_full` 语义） |
| 母语全文 | `chapters.nativeText`（仅双语/两文件导入；`role=native_support` 语义） |
| 母语简化/概括/讲解 | 能力声明为未生成；不伪造文本或音频 |
| 原生/合成音频 | 未生成；`capabilities.audio=false`、`synthesizedAudio=false`；显示不可用原因 |
| 时间对齐 | 仅文本范围结构化对齐 `AlignmentLink`（非媒体时间戳）；低置信/未确认默认 `pending` |
| 可播放能力 | 纯文本阅读可用；不显示虚假播放状态；后续手动制作入口不自动外发 |
| 语义锚点/切句 | 本地 `SentenceRange` 保留章节/段落/字符偏移与原文范围；`SentenceSegmenter` 可替换 |

## 3. 文本导入架构图

```mermaid
flowchart LR
  User[用户: 文件/拖放/粘贴/多TXT/双语] --> UI[TextWorkspace 导入预览]
  UI --> Worker[Web Worker text-worker.ts]
  Worker --> Decode[decodeTextBytes: BOM/UTF-8/UTF-16/GB18030/Big5]
  Worker --> EPUB[parseEpub: ZIP/spine/OPF/nav/cover; 无脚本/外链/DRM]
  Worker --> Chapters[detectChapters + cleanText + 人工章节操作]
  Worker --> Bilingual[parseBilingualImport + buildAlignmentLinks pending]
  Worker --> Hash[sha256 contentIdentity 重复识别]
  UI --> Preview[预览: 编码/章节/清理/重复/版本关联]
  Preview -->|确认| Store[saveImportedTextBook 单事务原子写入]
  Store --> Books[(IndexedDB books 元数据)]
  Store --> Ch[(chapters 章节分块正文+对齐)]
  Store --> Orig[(originals 原始章节)]
  Store --> Pos[(positions 小阅读位置记录)]
  UI --> Reader[Reader 章节按需加载 + segmentWindow 窗口化渲染]
  Reader --> Pos
  Reader --> Ch
  Reader -->|高级人工修订| Edit[updateChapterText: 最小变更范围失效重叠对齐]
  Edit --> Ch
  Edit --> Orig
  Books --> Backup[exportTextBook / importTextBackup 本地 JSON]
```

```mermaid
flowchart LR
  Player[单一播放宿主 Controller/AudioWorklet] --> Dock[全局 dock]
  UI[#texts TextWorkspace] -.不重建/不暂停.-> Player
  User[阅读/导入/翻页] --> UI
  UI --> IDB[(GlottoFlux.texts.owner)]
  UI -.无网络/无 AI/无 API.-> X[不上传]
```

## 4. 支持格式与限制矩阵

| 输入格式 | 支持 | 安全/限制 | 备注 |
|---|---|---|---|
| TXT 文件 | UTF-8/BOM、UTF-16 LE/BE、GB18030/GBK、Big5，自动+手动覆盖 | 不确定编码需手动确认；空文件/解码失败/空内容明确失败 | 超出常规大小由浏览器内存/配额与错误回滚保护 |
| 粘贴纯文本 | 支持 | 不持久化试验区外内容；解析用 Worker | 预览后确认写入 |
| 多个 TXT 按章节 | 支持多选/拖放/排序/删除/重试 | 空文件拒绝；每个文件一个章节 | 章节标题默认文件名 |
| 已有双语文本 | 中英交替行/段，两行/两段结构配对 | 结构配对默认未确认，不宣称语义对齐；混合/不等块警告 | 顺序可选目标/母语在前 |
| 两份独立语言文件 | 目标语 + 母语 | 必须恰好 2 个文件；章节数不匹配警告并保留未配对 | 章节数匹配仍为结构性未确认 |
| EPUB（无 DRM） | spine 顺序、元数据、目录、本地封面、章节/段落结构 | 拒绝 DRM/加密；拒绝危险路径/绝对路径/深嵌套；限制条目 ≤2048、单文件 ≤16 MiB、总展开 ≤128 MiB；不执行 JS、不加载外部图片/CSS/脚本；仅本地正文与 ≤512 KiB 封面 data URL | 不支持 DRM 绕过；字体/外链资源有意忽略 |
| 单语言 | 纯文本阅读 | 音频/翻译/对齐能力明确不可用 | 用户自行选择目标/母语 |
| 已有 `.gflux` | 保持既有原音/播放包路径 | 不改变既有私人书库/播放回归 | 与本阶段文本库分离、兼容共存 |

## 5. 章节、清理、切句与双语

- 章节模式：自动（保守标题规则）、每非空行、每个空行块、手动字符边界；预览修改标题/排序/拆分/合并/忽略/恢复原始。
- 清理：行尾空格、多余空行、删除空行、明确页眉页脚（第 N 页/Page N）、用户固定内容；默认全部关闭；修改只影响可预览正文，原始来源保留可恢复。
- 本地切句：中文 `。！？；…` 与英文 `.!?`，缩写表/小数/省略号/引号闭合/混排；保留偏移；窗口切句支持大单章。
- 双语对齐：结构配对生成 pending 链接；一对一按句子、块数/句数不等为多对一 `low`；人工确认/解除/合并/拆分/重新关联；修订文本最小变更范围失效重叠链接并平移后续偏移，不触碰其他章节。

## 6. 存储与性能约束

- 数据库：`GlottoFlux.texts.<owner || guest>`；stores：`books`、`chapters`（key `bookId|index`）、`originals`、`positions`（key bookId）。
- 原子导入：所有记录单事务写入；任意失败/quota 中止回滚，无部分书籍。
- 阅读位置：只写 `positions` 微小记录（实测约 112–113 bytes），不重写章节/整书。
- 阅读：按章节读取、`segmentWindow` 默认约 2200 字符窗口分段渲染，支持上一组/下一组与句子定位；不逐段/逐滚/逐 tick 持久化。
- 长书：章节分块、Worker 解析、按需展示；Node 性能脚本验证 10 万/100 万/500 万/1000 万中文字符、英文长篇、大量短章节、单超长章节；资源保护阈值（可用内存 >1 GiB、温度 <75°C、磁盘 >5 GiB、swap 增量 ≤512 页）生效，触发即 BLOCKED。

## 7. 隐私与账户

- 本机 per-owner 隔离；默认导入/阅读零网络请求、零 AI 调用、零 API 写入；`eraseTextData` 在账户删除时清除账户文本库。
- 测试哨兵覆盖文件名、正文、章节标题、作者、封面元数据、母语译文；检查网络、API、SQLite、账户导出、Web 存储、Outbox、播放会话、日志。
- 后续制作入口只链接到 AI 服务中心，必须用户另行手动发起与授权；本轮不调用真实 DeepSeek/MiMo/Google/Microsoft/OpenAI/MyMemory 等。
