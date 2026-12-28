# ADR-014 · 可选账户与顺序接力

所有者修订 C-12/G06。I-C 本地版的无账户限制仅适用游客。Node 24 ARM64 内置 SQLite 单实例，避免额外数据库进程。SQLite schema v1，拒绝未知版本。认证采用 express-session 和 Node scrypt。服务端从会话确定 accountId，设备标识只用于来源和审计。浏览器按标签选择登录会话，HttpOnly Cookie，严格同源，正式环境必须 HTTPS。游客不上传。退出隔离未确认数据，删除清理当前浏览器。共享 OS 用户可读本机文件，不能当作安全沙箱。

Session v2 不变。账户内 journeyId 标识一次旅程，deviceId 标识本地生产者，operationId 保持 ADR-012 三元组，localSequence 等于旅程 sessionRevision。writerFence 仅本机有效。服务端按账户和书的版本比较远端头，serverRevision 独立于围栏。同步 v1 分页传递初态和有序意图，双方用相同内容版本确定性重算，幂等重试须内容相同。分叉保留双方并停同步，不取最大进度。旧 IndexedDB 仍归游客，仅经确认迁入空书位，冲突拒绝。未知版本安全拒绝，升级需显式迁移。
