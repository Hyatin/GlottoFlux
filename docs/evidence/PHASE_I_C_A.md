# I-C-A · 从 106e851 增补

0 · a674fea 撤销账户延后约束，保留游客离线能力。ADR-014。

1 · apps/api/schema.ts、server.ts。Node 24 node:sqlite，事务迁移，Express 会话，设备会话列表及撤销，设置版本 CAS。scrypt N=131072 r=8 p=1，随机盐，限制同时一次哈希及每分钟 12 次认证。参数依据 [OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)，[会话中间件](https://expressjs.com/en/resources/middleware/session.html) 使用 SQLite Store。未启用邮件或外部身份。初次安装沙箱 DNS 失败，授权后安装通过。

2 · apps/web/src/database.ts、packages/application/src/transfer.ts。账户库按账号分库，书位含内容版本，旅程键独立。历史按生产者取证，确认仅清 Outbox，水位留在 meta。旧游客缺初态时使用首事件及最早策略重建，重放失败拒绝。npm run typecheck 通过。

3 · apps/api/sync.ts、apps/web/src/cloud.ts。每页至多 48 个操作，SQLite 比较书位版本，IndexedDB 增量重算。restore 可显式更新 attempt，旧输入保持原重放行为。首次 94/94 单测及类型检查通过，端到端见后。
