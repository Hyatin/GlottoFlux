# Phase II-3 实施证据 · 原声音频与文本关联

- 基准：`fac1f21bb588c8efbf4042907a798235490f882e`；实现：`packages/application/src/audio-source.ts`、`apps/web/src/audio-store.ts`、`audio-workspace.tsx/css`、`scripts/audio-accept.mjs`、`tests/audio-source.test.ts`；ADR-030/PHASE_II_3_SPECIFICATION；`cloud.ts` 账户删除清理音频分区。
- 单元测试（`tests/audio-source.test.ts` 6 项）：自然排序（第1/2/10集、001/002/010）、格式检测/平台可播放诚实判定、ID3v2 标签/封面、SRT/VTT/LRC 解析、负时间/结束早于开始/重复/越界/重叠展示与 `trustedSlices`、偏移/校正/确认/活跃 cue、内嵌章节多范围、一章多文件/一文件多章、合并范围不复制、拆分、1000 章元数据、媒体→语义迁移仅可信锚点、睡眠定时。
- 真实 Chromium `npm run test:audio` **15 项 PASS、9 张截图**（`docs/evidence/audio3/`，Chromium 156.0.8078.159）：
  - 10 个音频文件自然排序/手动排序/预览播放、无播放能力诚实显示、导入不可变资产（本机实际走 IDB Blob 回退，`storage=idb_blob`；OPFS 路径已实现但本 headless 环境未启用成功，标记 PARTIAL）。
  - 播放/暂停释放 object URL/src（`srcAfterPause=null`）/继续、单 audio 宿主、章节导航、±15s、1.5x、睡眠定时设置、独立媒体进度（178 bytes）。
  - SRT 导入、非法时间拒绝、重叠仅展示 `可信切片=false`、整体偏移 100ms、点击 cue 定位、用户校正保留。
  - 关联已有本地文本（顺序映射、不伪造对齐）；合并章节仅合并范围引用（ranges=2）；替换音源保留章节/字幕/媒体进度。
  - 30min 与 60min 单文件 WAV 导入并中/末定位（打开 92ms/85ms；未一次解码完整 PCM）。
  - 隐私：文件名/标题/作者/字幕哨兵仅存在本地 `GlottoFlux.audio.guest`，Web storage/session+outbox/网络/console 无泄漏；零 API/第三方请求。
  - 深/浅色、中/英、390×844 移动库/播放器无横向溢出；原 F-B `.gflux` 播放期间导航音频工作区仍单 mount/controller。
- 状态区分：
  - **PASS**：上述 15 项、6 项单测、全量 373 项测试。
  - **PARTIAL**：OPFS 生产路径实现但本轮 headless 写回退 IDB Blob；M4B 内嵌章节/封面章节标记仅模型支持，解析未自动化；字幕与章节映射按当前章节/顺序关联；睡眠定时 UI 可设置与纯逻辑测试，未等待真实 5 分钟到期。
  - **NOT RUN**：超过 256MiB 单文件浏览器导入（存储抽象按流式设计且无 256MiB 固定限制，但未实际生成/上传 260MiB 验证）；100 个章节 UI 导入（10 章已测，1000 章元数据单测）；至少 30 分钟真实连续音频渲染耐久/定期采样（仅 30/60min 文件导入与定位）；物理扬声器/人工听感；真实 ASR/翻译/TTS/自动对齐/社区/批量制作；真实外部供应商调用。
  - **BLOCKED**：当前环境/无物理设备的人工听感与 30min 真实时间耐久未执行；免费直连 P0 保持原状态。
- 未完成 II-2-R 浏览器专项：1M/3M/5M/10M 浏览器全链路、100/1000 对齐编辑浏览器 UI、备份并发/中止浏览器注入列 NOT RUN/PARTIAL（见 PHASE_II_2_R）。
