# ADR-032 · 资产身份、恢复与存储完整性（Phase II-3-R2）

- 状态：接受（Phase II-3-R2，2027-01-01）；修订 ADR-031 的工程默认，不改变 ADR-019 客户端优先与私人内容本地边界。
- 上下文：Phase II-3-R 后复核发现 staging 恢复清理可能删除活动写入、进度按位置恢复会在章节合并后漂移、大文件替换用户断言可能被当成完整内容验证、暂停/恢复缺少分项误差与真实时间耐久证据。
- 决策：
  1. **Staging 生命周期与所有权**：每个标签页/写入者持有独立 `ownerId`、单调 `fence` 与 30s lease（10s 心跳）。状态机 `writing → verifying → committing → committed | cancelled | failed | abandoned`（`abandoned` 为清理者原子认领后的回收态）。标记字段、迁移、禁止删除活动/被引用媒体、失败删除可重试、旧清理者不能清除新所有者标记等契约见 [PHASE_II_3_R2_CONTRACT](../PHASE_II_3_R2_CONTRACT.md)。提交元数据事务必须在同一事务中校验标记 owner/fence 并删除标记；残留 `committed` 标记只删标记，不删除已提交/被引用媒体。媒体删除错误不再静默吞掉：清理失败保留 `abandoned` 标记，lease 到期后下一轮恢复重试。
  2. **稳定媒体进度身份**：`AudioMediaProgress` 以 `assetId + rangeId + range bounds + offsetInRangeMs` 为主身份，附带 `assetVersion`、`structureRevision`、`chapterId`、`revision`、`writerId`、`writerFence`、`leaseUntil`。规范绝对位置恒为 `range.startMs + offsetInRangeMs`，播放倍速永不缩放媒体坐标。恢复优先 `rangeId+assetId`，其次同资产范围边界/索引提示；唯一候选才自动落点；多候选、缺失资产或结构变化导致不一致时标记 `needsReview`（缺失资产 `unresolved`，偏移置 0），绝不静默恢复到另一资产。章节合并/拆分/重排通过原子事务同时更新 chapters、subtitles、progress、book `structureRevision` 与迁移结果。
  3. **多标签页进度所有权**：`claimAudioProgressOwnership` 在新写入者时递增 `writerFence` 并更新 `revision`；`saveAudioProgress` 对带 CAS 字段的记录要求 `writerFence` 与 `revision` 同时匹配；旧标签暂停/关闭/`visibilitychange` 保存只在仍持有所有权时执行，冲突时停止播放并提示，不覆盖新标签。旧时间戳守卫仅用于缺少 CAS 元数据的旧记录，不用于新记录最大进度合并。
  4. **替换身份语义**：区分 `verified_same_content`（双方完整流式 SHA-256 相等，唯一允许 `relink_same_asset`/`FULL_CONTENT_IDENTITY_MATCH`）、`user_asserted_same_content`（仅用户断言，非 verified；仅在旧源缺失时 `relink_user_asserted`）、`different_content`（摘要不一致，用户确认不可覆盖）与 `unknown_identity`。替换时新旧媒体均以 1MiB 分块流式 SHA-256 计算全量身份，不设 64MiB 正确性上限（64MiB 仅决定导入时是否预先记录哈希的调度策略）。未知/断言身份且旧源存在时必须显式四选一：重新关联原文件（仅旧源缺失）、替换为不同音源新版本、保留旧源并新增版本、取消；不自动删除旧源，不把用户断言记录为完整内容验证。不兼容范围需单独确认，缩放范围并使字幕/进度 `needsReview`。
  5. **恢复与耐久测量**：恢复测量分别记录暂停前媒体 `currentTime`、持久化 DB 偏移、重开 DB 记录、重开后媒体 seeked 位置、首次恢复播放位置、稳定播放位置、资产/范围身份，并分别报告暂停持久化误差、DB 重开误差、seek 误差与续播误差；覆盖 0.5–2.5x、标签关闭/重开、页面重载、完整 Chromium 进程重启、异常退出与非零范围坐标。真实时间耐久单列 30–60 分钟观测与资源守卫，睡眠 5 分钟到期另测，不能缩短耐久。
- 验证：`tests/review-fixes-8.test.ts`、`npm run test:audio-staging`、`npm run test:audio-r2`、`npm run test:audio-recovery`、`npm run test:endurance` 与 Phase II-3-V 真实浏览器报告（见 docs/evidence/PHASE_II_3_R2.md、PHASE_II_3_V_FINAL.md）。
- 代价/未变更：不新增供应商、不进入 II-4、不引入云同步或服务端内容重放；`trustedAlignment=false`、原始音源本地优先、账户仅同步轻量状态的原则不变。
