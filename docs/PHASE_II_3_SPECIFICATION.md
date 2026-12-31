# Phase II-3 规范 · 原声音频来源、导入、播放与关联

- 状态：II-3.0–3.4 可执行范围实现（2026-12-31）；证据 [PHASE_II_3](evidence/PHASE_II_3.md)；ADR-030。
- 编号映射：II-2-R 评审修复 → II-3.0 音频来源架构 → II-3.1 本地导入 → II-3.2 长音频存储与播放 → II-3.3 字幕/原文关联 → II-3.4 性能隐私综合验收。
- 关系图：原声文件→不可变 AudioAsset（OPFS/IDB Blob）→ MediaRange → AudioChapter/AudioTrack；字幕 SubtitleTrack→cue 时间（展示 vs trustedSlices）；本地文本通过 `linkedTextBookId`/textChapterIndex 顺序关联（不伪造语义对齐）；播放进度 `AudioMediaProgress` 独立于语义学习进度；未来 ASR/对齐可信锚点才可迁移。
- 支持格式/平台矩阵：MP3/WAV/FLAC/M4A/AAC/OGG/OPUS/M4B 按扩展名/MIME 识别 + 浏览器 `canPlayType` 与元数据探测实际判定；无法播放/探测失败明确显示原因且不纳入播放书库；ID3v2 标题/作者/专辑/本地封面解析；M4B 内嵌章节模型已支持（本次未自动化解析 MP4 chapter atoms，标记 PARTIAL）。
- 能力状态如实：可收听；文本关联后可阅读；字幕存否；文本双语仅文本层、音频语义对齐未验证；待识别/待翻译；缺少音源可重新关联；不显示虚假制作成功。
- 未来流程与供应商分离：见 ADR-030；不自动调用任何外部服务，不进入自动 ASR/翻译/批量 TTS/社区。
