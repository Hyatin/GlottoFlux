# Phase II-4 隐私专项证据

- 浏览器验收：`scripts/asr-accept.mjs` PASS（`docs/evidence/asr/results.json`，17 项检查）。
- 隔离存储：ASR 任务与转写保存在 `GlottoFlux.asr.<owner>`（游客 `GlottoFlux.asr.guest`，账户独立 UUID 分区）；音频仍为原有不可变 `AudioAsset`；不写入 `GlottoFlux.sessions`/`GlottoFlux.private.*`/Outbox/服务配置数据库。
- 账户 API/同步：游客识别过程零 `/api/` 请求；网络请求仅构建静态源 `127.0.0.1:4320`、本机 ASR 助手 `127.0.0.1:18765` 与 blob/data（浏览器本地对象 URL）；无任何第三方主机。
- 私人标记扫描：使用文件名/书目标题标记 `PRIV_ASR_MARKER_9c1f` / `PRIV_ASR_TITLE_9c1f`（转写正文为真实本地识别结果）：
  - 请求 URL/请求体（含 API 代理记录）无标记；
  - 账户 API 请求体/URL 无标记；服务器静态日志无标记；
  - 浏览器 `localStorage`/`sessionStorage` 元数据无标题/文件标记；
  - `GlottoFlux.sessions*`/`GlottoFlux.private*`/`GlottoFlux.services*` 全量记录 JSON 无标记；
  - 页面控制台日志无标记；
  - API 服务器 SQLite 文件原始字节无标记（停止服务后读取 69,632 bytes）；
  - 仅本机 `GlottoFlux.asr.guest` 转写文档包含预期本地转写内容（与私人内容本地保存契约一致）。
- 身份隔离：游客建立音频与转写后注册独立账户并进入音频工作区，游客音频书与转写不可见；登出后游客书库与转写（含离线编辑/确认保护内容）完整保留；账户 `GlottoFlux.asr.<uuid>` 与游客 DB 分区独立；账户删除流程已接入 `eraseAsrData(account)` 擦除账户 ASR 分区（代码路径 `apps/web/src/cloud.ts`）。
- 外发授权：真实识别属于 `user_local_service`，界面显示「本机自选服务（不会外发到第三方）」，不要求外部同意；`authorized_provider_direct` 适配器仅在显式同意、凭据有效、非完全本地、非收费/未知费用时经统一执行器发送（单元测试验证 localOnly/consent/revocation/cancel 均在 transport 前阻止，调用计数 0）。本轮零外发权限下，OpenAI 兼容 ASR 适配器与界面额外以 loopback 检查在 transport 前拒绝非回环端点（`EXTERNAL_ASR_NOT_AUTHORIZED`，单元测试第 8 项验证调用计数 0）。
- 断网：已有转写可本地编辑并保存；未缓存范围的新任务显式进入 waiting_external/NETWORK_ERROR，无静默供应商切换、无第三方外发请求。
- 未运行项：真实外部供应商外发（权限为零，保持 BLOCKED）；真实公共 API 隐私探针未发起。
