# Phase II-5A 对齐工作区与验收报告

## 真实 Chromium 验收（`scripts/alignment-accept.mjs`，`alignment-regression/results.json`）
- 合成中文/英文书籍经文本工作区导入 → 打开跨语言版本对齐工作区 → 选择左右版本 → 结构预览：两侧章节树/统计显示，原书 `contentHash/revision/chapterCount` 在完成后保持不变。
- 本地对齐任务完成并持久化：`alignment.guest` work=1、editions=2、revisions>=1、tasks complete；合成夹具 4 对章节、15 组初始候选（unmatched left/right 2/2）。
- 选择待复核组确认：仅所选 1 组变为 user_confirmed，写入 undo（confirmed=1）。
- 解除受保护组 → 撤销恢复：组存在且仍为 user_confirmed；之后手动关联未匹配锚点并保存，最终重载统计：章节对 4、候选组 16、待复核 4、推断 10、已确认 2、未匹配 3/3。
- 刷新后重新打开工作区恢复当前修订与确认状态；桌面截图 `01..04`，移动 390×844 截图 `05` 无横向溢出。
- 所有自动结果初始状态仅 inferred/needs_review；无自动 verified。

## 已知限制
- L4 语义向量与 L5 大模型仅接口预留，本轮禁用/未调用（禁止下载模型/外部服务）。
- 大型真实私人样本全量对齐的覆盖率较低（结构差异大时多数为 needs_review/未匹配）；需人工锚点/局部重算补充；不能把结构覆盖率当语义准确率。
- 任务暂停/继续/取消按钮与状态持久化已实现；2000 句以上长章节的 UI 交互式暂停在自动化中未单独做长时暂停测试（由分章 yield 与任务状态保证续作）。
