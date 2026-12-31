# ADR-031 · 音频资产生命周期、存储回退与播放范围运行时

- 状态：接受（Phase II-3-R，2027-01-01）
- 决策：
  1. 原声资产不可变；不同音源替换必须写新 mediaKey/新资产版本，staging 标记后以单事务原子切换章节范围/字幕/进度/书目；旧原版保留 supersededBy，失败清理暂存、原版可恢复；相同完整内容身份才 relink_same_asset；完整内容身份用 1MiB 分块流式 SHA-256，≤64MiB 导入记录，超大文件关键替换需用户明确确认；删除源资产仅允许无引用。替换分级 relink_same_asset/replace_compatible_asset/replace_new_recording/replace_incompatible_content/delete_source_asset；不兼容内容需确认并缩放范围、字幕/进度 needsReview，不无条件继承。
  2. 存储：OPFS API 以正确接收者调用并分类诊断（API_MISSING/INSECURE_CONTEXT/PERMISSION/DIRECTORY/WRITE/QUOTA/ABORT）；仅 unsupported/unavailable 明确回退 IDB Blob 并记录 storageDiagnostics；quota/abort/implementation 错误不吞掉、不重复写；mediaKey 独立于 assetId；staging store 恢复清理；配额预检先于写入。
  3. 播放：单 HTMLAudioElement 宿主 + runtime 身份（book/chapter/range/asset/generation/rate）；MediaRange 半开区间，50ms watchdog + timeupdate 在 range.endMs 自动进入下一范围/章节或最终停止；旧 generation 回调失效；暂停释放 src/objectURL，恢复按规范进度重建；不伪造句级语义锚点。
  4. 进度：canonical 来源为 rangeIndex+offsetInRangeMs+assetId+chapterId+playbackRate；absoluteMediaMs=range.startMs+offset（绝不乘 rate）；旧错误 absolute 由 offset 重算并 needsReview；有界覆盖式保存（1s 节流 + 关键操作/页面生命周期立即保存），串行写队列 + 更新时间防旧覆盖；默认暂停恢复；不建永久播放历史。
  5. 字幕：时间结构合法与语义可信分离；零/负/非有限/倒序/索引非法拒绝；重叠仅显示 trustedSlices=false；普通字幕 trustedAlignment=false、eligibleForSemanticProgress=false；按所属资产/版本/范围校验；换源/章节变更后重算 needsReview；100k 规模 O(n log n) 校验与 O(log n) 索引，诊断有界。
