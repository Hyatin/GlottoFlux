# Phase II-4B.0/4B.1 大型压缩音频有界提取架构设计

- 状态：已实现并验证（2027-01-01）；关联 [Phase II-4 规范](PHASE_II_4_SPECIFICATION.md)、[Phase II-4-R 修复报告](evidence/PHASE_II_4_R.md)、[ADR-034](adr/0034-bounded-media-extraction-and-asr-transaction.md)。
- 问题：既有 `apps/web/src/asr-audio.ts` 对压缩音频在 16MiB/15min 以内整文件 `OfflineAudioContext.decodeAudioData`，超过即 `AUDIO_DECODE_LIMIT`；短 MP3 每个窗口也会反复整文件解码，无法支持长篇小说有声书。

## 1. 可替换接口（`apps/web/src/media-extract.ts`）

```ts
interface BoundedMediaExtractor {
  id: string;
  methods: readonly MediaExtractionMethod[]; // wav_pcm_slice | mp3_frame_slice | bounded_compressed_decode
  supports(blobSize: number, request: MediaExtractionRequest): boolean;
  extract(blob: Blob, request: MediaExtractionRequest): Promise<ExtractedPcmSlice>;
}
```

- 输入 `MediaExtractionRequest`：资产身份/版本/格式/文件名、目标 `[startMs,endMs)`、可选预卷、`AbortSignal`。
- 输出 `ExtractedPcmSlice`：有界 16kHz 单声道 PCM16、时长、来源范围、方法、预卷/解码字节/帧数、容器时长、缓存命中。
- `BoundedMediaExtractorRegistry` 支持替换/注册实现；默认优先级：WAV 直接范围切片 → MP3 帧索引切片 → 小型压缩文件有界整解码回退。失败的实现不影响其他格式；未知格式明确 `UNSUPPORTED_AUDIO_FORMAT`。
- 保持原声资产不可变；提取只读取 Blob 切片，不写回资产、不上传远程转码、不返回无界 PCM。

## 2. WAV PCM 范围切片

- 只读取最多 1MiB WAV 头解析 `fmt ` / `data`；按帧偏移读取目标范围字节（≤32MiB 切片上限），支持 8/16/24/32-bit PCM 与 32-bit float、多声道下混、16kHz 单声道重采样；不读全文 PCM。

## 3. MP3 有界帧切片（`packages/application/src/mp3.ts` + `apps/web/src/asr-audio.ts`）

1. **帧索引扫描（有界内存）**：跳过开头 ID3v2（只读 10 字节标签头），识别尾部 ID3v1/APE；以 256KiB 缓冲区顺序扫描 MPEG Audio Layer III 帧头（拒绝非 Layer III/free bitrate/保留采样率），记录每帧字节偏移、采样率、声道、帧长与累计时间；支持 CBR/VBR、MPEG1/2/2.5（1152/576 samples/frame）；损坏/杂散字节/截断帧有界跳到下一合法帧并记录 `corruptBytesSkipped`；有效帧数为 0 明确 `CORRUPT_MP3`。
2. **Xing/Info/LAME 元数据**：仅读取首帧（≤约1帧字节）检测 Xing/Info 帧并解析 LAME 编码器延迟/填充；首帧为 Info/Xing 时按浏览器 gapless 解码时间线计算 `timelineShiftSourceSamples = samplesPerFrame + encoderDelay + 529`（529 为实测 Chromium/FFmpeg 原始帧切片解码器延迟常数；普通无标签帧延迟为 0）。
3. **范围选择**：按目标 `[startMs,endMs)` 及默认 2s 预卷/至少 12 帧解码上下文选出连续帧范围，切片字节上限 96MiB；`selectMp3SliceRange` 返回帧起止、字节切片、解码起点/终点与预卷。
4. **有限解码**：只将选中帧字节（30s 约 192–385KiB，视码率）送入 `OfflineAudioContext` `decodeAudioData`（16kHz 上下文），不传入整文件；按时间线偏移裁剪并重采样为 16kHz mono PCM16；填充/裁剪到精确请求时长；支持 `AbortSignal`（预取消与进行中取消均 `CANCELLED`）。
5. **索引缓存**：按 `assetId + assetVersion/storageKey + format + fileName + blobSize` 做有界 LRU（最多 4 项/总计 300,000 帧，仅缓存帧索引，不缓存 PCM）；音源替换/版本变化不命中旧索引；100 窗口连续提取只扫描一次索引。
6. **失败/回收**：损坏/解码失败显式错误（`CORRUPT_MP3`/`MP3_DECODE_FAILED`/`MP3_INCONSISTENT_SAMPLE_RATE`）；临时输入仅内存 Blob slice，不写书库；单窗口结束释放。

## 4. 按需加载与依赖影响

- `asr-runner.ts` 改为在真正执行识别窗口时 `await import('./asr-audio.ts')`；构建产物将提取器拆为独立懒加载 chunk（`dist/assets/asr-audio-*.js` 约 11.6KiB / gzip 约 4.4KiB），普通播放器不加载 MP3 帧解析/提取代码。
- **未新增运行时依赖**：MP3 帧解析为纯 TypeScript；解码复用浏览器自带 `OfflineAudioContext`；**未使用** WebCodecs（本机 Chromium 156 headless 中 `AudioDecoder` 不可用，已实测）和任何外部转码服务。
- 测试夹具使用本机既有 `ffmpeg` (`libmp3lame`) 生成，仅测试期使用，不进入产品运行时；夹具位于忽略目录 `test-results/asr-extract-fixtures/`，不提交 Git。

## 5. 验收证据（`docs/evidence/asr/phase-ii-4r/extraction-results.json`）

- `scripts/asr-extract-accept.mjs` PASS 14 项（真实 Chromium + 真实本地生成 MP3，独立 ffmpeg 参考解码对照，真实资源守卫）：
  - 夹具：3min 2.22MB、>15min(1000s) 6.00MB、30min 10.86MB、60min 21.66MB（**>16MiB**）、VBR 30s、替换用短文件、损坏文件；均为本地原创粉噪声信号循环/生成长文件（独立内容为生成器原创噪声，非商业音频；长文件为真实完整时长）。
  - 中段/尾部 30s 提取：`mp3_frame_slice`，容器时长匹配，切片解码字节仅 0.19–0.38MB（相对 21.7MB 整文件）；与 ffmpeg 参考解码 1s 采样对齐 lag=0、相关系数 0.93–0.98；耗时 69–311ms。
  - VBR 非零起点 7–17s 提取通过（corr 0.9662 lag0）。
  - 30min 文件连续 100 个 2s 窗口：全部成功，索引扫描 1 次、缓存命中 99，总耗时约 6.7–7.5s，平均约 67–75ms/窗口。
  - 取消/恢复：预取消与进行中取消均 `CANCELLED`，下一窗口成功。
  - 损坏 MP3 显式 `CORRUPT_MP3`；资产版本替换使索引缓存失效（v1 185s vs v2 25s，v2 再次命中）；可替换提取器注册/重置通过。
- 已知限制：Xing/LAME 对齐使用实测 Chromium 解码器延迟常数（529 samples）；不同浏览器解码器实现可能偏移，浏览器验收针对本机 Chromium 156；MP3 索引扫描需顺序读取文件头/帧边界一次（缓存后每窗口仅读目标切片，不整本解码 PCM）；MP3 以外超过 16MiB/15min 的压缩格式仍返回 `AUDIO_DECODE_LIMIT`（可后续通过同一接口增加 FLAC/MP4 提取器）。
