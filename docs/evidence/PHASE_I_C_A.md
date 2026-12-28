# I-C-A · 从 106e851 增补

0 · a674fea 撤销账户延后约束，保留游客离线能力。ADR-014。

1 · apps/api/schema.ts、server.ts。Node 24 node:sqlite，事务迁移，Express 会话，设备会话列表及撤销，设置版本 CAS。scrypt N=131072 r=8 p=1，随机盐，限制同时一次哈希及每分钟 12 次认证。参数依据 [OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)，[会话中间件](https://expressjs.com/en/resources/middleware/session.html) 使用 SQLite Store。未启用邮件或外部身份。初次安装沙箱 DNS 失败，授权后安装通过。

2 · apps/web/src/database.ts、packages/application/src/transfer.ts。账户库按账号分库，书位含内容版本，旅程键独立。历史按生产者取证，确认仅清 Outbox，水位留在 meta。旧游客缺初态时使用首事件及最早策略重建，重放失败拒绝。npm run typecheck 通过。

3 · apps/api/sync.ts、apps/web/src/cloud.ts。每页至多 48 个操作，SQLite 比较书位版本，IndexedDB 增量重算。restore 可显式更新 attempt，旧输入保持原重放行为。首次 94/94 单测及类型检查通过，端到端见后。

4 · 账户入口和响应式书库沿用播放器，语言偏好独立于已发行音轨。当前草稿显式保存为账户默认或本书策略，恢复到草稿后仍须应用。已存在旅程恢复 active/pending，新旅程依次查本书、默认、内置。回退继承当前策略。见 [桌面](ica/desktop.png)、[移动视口](ica/mobile.png)。

## 架构与关系

```mermaid
flowchart LR
  UI[React 编辑器与账户] --> C[Controller]
  C --> E[Session v2 reducer]
  E --> I[IndexedDB CAS]
  I -->|提交后| W[AudioWorklet]
  W -->|证据| C
  I -->|后台分批| S[cloud.ts]
  S -->|同源 POST| A[Express + 会话]
  A --> R[重算操作及服务端 CAS]
  R --> D[(SQLite)]
  D -->|增量操作| S
  S -->|重算并落库| I
```

```mermaid
erDiagram
  accounts ||--o{ sessions : authenticates
  accounts ||--o{ settings : versions
  accounts ||--o{ books : owns
  accounts ||--o{ journeys : owns
  books ||--|| journeys : current
  journeys ||--o{ operations : orders
  operations ||--o{ facts : produces
```

sessions 含设备及撤销句柄，settings 按 scope、v 保存偏好和策略版本。books 的 j/v 是逻辑书位及同步头，journeys 保存 seed、最近快照、来源标志和 revision。operations 按账户、旅程、序号分页，facts 按操作和种类存储事件、故事与曝光增量。外键删除级联，书位到旅程由事务维护。保留原始 actor，授权只从服务端会话确定。独立学习模块尚未建立，保存现有曝光。

## API v1

同源 POST /api/{action}，application/json，体含 version=1，限制 2 MiB。X-Tab 为随机 UUID 选择签名 Cookie，X-Account 校验与当前会话一致。成功返回 version、account 和业务 data。错误 400 无效输入，401 身份无效，403 来源或请求类型错误，409 冲突，429 节流，503 SQLite 故障。

| action | 输入及输出 |
| --- | --- |
| register / login | name、password、device，返回账户 ID，签发 HttpOnly SameSite Strict 会话，绝对 24h，正式模式 Secure |
| profile | name、handle、devices、books、settings，书含 b、j、v、cursor、n |
| setting | scope 为 language、target、native、default 或书 ID，v 和 value，返回新版本。相同值幂等 |
| push | b、预期 v、page，回退附 parent、parentV，游客导入附 total。返回 v、n、tip |
| pull | b、v、from，返回 page、n、v，空书位返回 null |
| revoke / logout | 按本账户 handle 撤销或撤销当前会话 |
| export / delete | 导出服务端账户、设备和业务数据，不含凭据。删除级联并通知本浏览器关闭该身份，删除其 IndexedDB |

page 包含 seed、from、guest、facts，每个 fact 是 operation 和 payload。最多 48 条。双方用已校验随附清单重算，校验操作与证据引用，沿用 ADR-012 唯一键。首次拉取从零开始，此后只拉新页。旧设备的媒体信息只参与历史验证，接管时更新本机 fence、run、epoch 和 attempt 后暂停。后台每 2.5 秒检查当前书，先提交本地再上传。服务端重算并原子写入，收到确认才移除 Outbox 并保存本地确认前缀。不同内容重用同键或书头分叉时保留两端，暂停同步。

旧同源 GlottoFlux.sessions 继续归游客，账户库加独立后缀。迁入只复制选中书的当前旅程，确认后分页上传，最后一页才发布书位。中断可重送同一前缀，已有其他旅程时拒绝。单纯登录不迁入。退出保留账户未同步操作，重新认证并打开该书时重试。没有删除原游客库的路径。

## 验收追踪

| P0 增补 | 原基线 | 对应测试 |
| --- | --- | --- |
| GF-A01 | G06 / T46 | A01 注册登录、错误、限流、退出；A02 越权拒绝；A03 过期和撤销；A17 标签隔离 |
| GF-A02 | G06 / T55 | A04 游客刷新；A05 迁入、重复迁入、损坏页重试 |
| GF-A03 | G06 / T46 | A06 默认、A07 本书、A08 临时策略 |
| GF-A04 | G06 / T46、T55 | A09 接力、A10 新身份、A11 离线重试、A12 重发、A13 回滚、A14 清队列、A15 历史生产者、A16 分叉、A18 重启、A19 数据库与版本拒绝 |
| GF-A05 | G06 / T46 | A20 导出、删除、当前库清理 |

实现见 scripts/accounts.mjs 与 tests/accounts.test.ts。真实 HTTP、临时 SQLite、独立 Chromium BrowserContext、IndexedDB、真实 FLAC 解码。三次故障定位涉及首次保存与 Express 自动保存重复、共享 Store 重复绑定监听器、认证跳转提前消耗重载租约。改为会话插入幂等、按请求构建 Store、认证检查在库连接之前且保留本标签重载权。最初 preserve 进程中断 143，保留 regression2.txt，单独复跑。预期注入 401、400、409、503 和限流不代表通过线上安全审计。

## 实测与边界

树莓派 5 ARM64，Node 24.24.0，SQLite 3.54.1，Chromium 156.0.8078.159 headless。各项单次采样，部分浏览器并行，受本机负载影响。

- [原回归 14 模式](ica/regression1.txt)、[preserve 复跑](ica/preserve.txt)、[long 和 ten](ica/long.txt) 共 17 模式通过。F-B 96 锚点 139.973 秒，gold/preserve 到 F20 分别 200.8/212.415 秒。ten 有 10 次播放、9 个间隔。真实 IndexedDB 2000 次写入 7462.3 ms，P95 5.6 ms，估算增量 13,799,424 B。原模式在集成期间分组执行，后续仅账户分支另跑专项。
- [账户](ica/accounts.txt) 在两个独立浏览器上下文之间交接，首端迁移超过 48 条操作，播放后在 F1、revision 63 确认，关闭页面并重启 API，第二端新 run 恢复并继续。含 200 次串行 HTTP 设置写入。测试账号和临时密码由隔离脚本使用，凭据不落日志。截图为 1280×920 和 390×844 视口。
- [服务端](ica/growth.txt) 运行 node --experimental-transform-types scripts/bench-account.mjs，100 批每批 48 条 continuous 设置操作，直接调用服务端事务，排除 HTTP、客户端造数及语音。总 2724.71 ms，批次 P95 50.76 ms，最大 104.46 ms。SQLite 从 77,824 到 10,600,448 B，末次进程 RSS 124,993,536 B。不是多用户峰值测试。
- [F-C](ica/engine.txt) 192 MiB V8 堆上限，每组 90 样本。10k 冷热 P95 4.151/2.528 ms，100k 9.890/3.409 ms，最大队列均为 1。只测逻辑引擎。

## 限制和移交

本地数据按应用身份隔离，无静态加密，无法对抗同源恶意脚本、开发者工具或 OS 直接读盘。账户启动需要认证服务。已打开的页面断网仍能操作已可用资源，未提供离线冷启动或整书缓存。同步以当前书为单位，切书前未上传的操作保留到下次打开。服务端导出不含未同步的分支，删除不能远程擦除离线设备。撤销在后续认证请求时生效。会话限流为单进程，生产代理、TLS、分布式限流、独立安全审计、外部身份及邮件验证重置均 NOT RUN。数据库单实例同步调用会占用事件循环，历史未压缩，首次设备恢复须分页重放。无并发分支自动合并或冲突选择器。I-E 保留命名策略。

I-D 继续验收保调变速、真机触摸、后台和锁屏、蓝牙控制、扬声器及人工听感、真实边界与衔接、Safari/Firefox/WebKit、数小时运行、历史增长与压缩、大书资源分页。当前变速改变音高，隐藏暂停。上述产品级验收、翻译与剧透人工审查均 NOT RUN。本轮无公网部署。

## 交付检查

a674fea 规范，79f2974 认证与数据库，ef85a6e 本地隔离，30d2b98 同步与恢复，I-C-A.4 提交含账户 UI、专项测试和证据。见 [工程原始记录](ica/checks.txt)，lint、typecheck、97/97（原 94 + 3）、build、diff --check 通过。A12 对上传页在 IndexedDB 固定结束水位，丢失确认后即使产生新修改也重发原页。一次后台专项进程中断 143，前台完整重跑 A01–A20 通过。200 个串行 HTTP 设置请求用时 1312.84 ms，混合旅程及设置后文件 315,392 B。测试含回环通信、浏览器自动化开销，不推算公网吞吐。
