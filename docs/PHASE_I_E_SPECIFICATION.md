# I-E · 自适应收听规范

继承 ARCHITECTURE_PRINCIPLES 和 ADR-021。Book ID 表示作品，Edition 表示语义及翻译版本，Media 表示声音版本。不同 Edition 禁止套用位置，Media 变化只复用可信语义边界。

A 持久配置为账户默认、书籍偏好和用户主动保存的 Listening Mode。模式包含名称、Policy 定义、收藏和顺序。内置模板使用语言角色。显式临时调整优先于当前选中模式、单书、账户、内置。选择后复制解析为独立执行策略，删除或修改库中模式不改变当前运行。模式库以整体 CAS 处理低频编辑，离线保留一个草稿和基版，冲突需用户选择，空库版本也保留。

B 当前状态是 Active Policy、Pending Policy、Story Cursor、Playback Focus、当前层级执行栈、间隔和累计时长。Policy v1 仍表示平面顺序。可选 hierarchy v1 在叶步骤序列上定义有序连续半开子序列，嵌套或分离，禁止交叉。每层独立粒度、重复和间隔。Execution Frame 为当前子组半开语义范围及周期，路径由步骤索引确定。Execution Cursor 为外层范围、周期、当前步骤、栈、重复和片号。状态戳新增版本表示栈，仅上传整数，不传内容。恢复重新验证合法边界，重新分配运行身份。
唯一主路径沿用明确选择或目标全文优先的自动选择。仅全部祖先和步骤首遍且媒体连续有效才推进。父级可在任何顺序复听。NEXT_CYCLE 等待最外组全部步骤和周期完成，NEXT_ANCHOR 等待当前可信媒体片段。NOW 从下一未确认主线开始。间隔只取下一实际转移对应的 repeat、step、cycle 或 unit，结束多层时取发生后继的层，不叠加，最后无等待。

C 临时状态为精听、速度、局部循环、试播、编辑草稿、估时、界面和定时。Temporary Review 先提交暂停主线，独立运行身份，共用唯一音频宿主；只有按角色累计的有效时间写回。刷新回到安全暂停主线。时间估计只读本地切片，重复算术折叠，不推断未知网络开销。

```mermaid
flowchart LR
  UI[播放器 / 模式编辑] --> Draft[草稿与模式定义]
  Draft --> Preview[本机范围预检与估时]
  Preview --> Core[确定性调度与唯一主路径]
  Private[本机内容包] --> Preview
  Demo[公共示例] --> Preview
  Core --> DB[本机最新状态]
  DB --> Audio[单一音频宿主]
  Audio -->|真实证据| Core
  DB -->|有界戳与累计值| API[账户服务]
  Draft -->|主动保存配置 CAS| API
```
```mermaid
flowchart TD
  Start[选书恢复] --> Play[选择模式]
  Play --> Live[播放当前层]
  Live --> Pause[保留主线并暂停]
  Pause --> Review[临时精听]
  Review --> Resume[退出或完成]
  Resume --> Live
  Live --> Switch[切换意图]
  Switch -->|安全边界| Play
```
