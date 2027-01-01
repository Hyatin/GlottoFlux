# ADR-036 · 渐进式内容生产与 TTS 架构（设计冻结）

- 状态：已接受（Phase II-6.0 设计）；不授权实际批量 TTS/供应商调用
- 关联：[ADR-019](0019-client-first.md)、[ADR-033](0033-original-audio-asr-transcription.md)、[ADR-034](0034-bounded-media-extraction-and-asr-transaction.md)、[ADR-035](0035-translation-workspace-and-providers.md)
- 规范：`docs/PHASE_II_6_0_SPECIFICATION.md`，契约：`packages/contracts/src/progressive-production.ts`

## 决策
1. 四条内容入口（单语文字、已有双语/多语版本、原始音频、混合资产）统一汇入 `ProductionAssetRef` 与语义窗口模型；已有合法译文/原声不重复生成。
2. 按章节/语义窗口渐进生产，优先级固定为用户请求 > 当前播放与即将缺失 > 下一章预取窗口 > 指定范围 > 后台；后台受并发/内存/存储/预算硬上限。
3. 资产角色严格分离，播放器设置（粒度/重复/语言顺序/间隔/播放速度）永不触发翻译或 TTS；修改译文只失效对应范围派生音频；换音色仅失效对应合成音频；模型合成语速与播放器变速独立。
4. 私人内容与合成资产默认客户端自治，不自动上账户同步；分享须独立发布授权与权利许可；本轮不开发社区服务端。
5. 本轮零 TTS 供应商调用、零模型下载、零密钥读取、不实现批量 TTS；实际 TTS 只能在所有者单独授权与后续 ADR 后实施。
