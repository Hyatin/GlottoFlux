# 费用与数据流契约

## 费用状态
- `free`：仅服务声明为免费时显示「免费（服务声明，已确认 0）」。
- `estimated` / `estimated_only` / `uncertain` / `reserved` / `confirmed` / `released`：遵循执行器费用状态；`unknownNotFree:true` 始终存在。
- 未知或仅估算绝不显示为免费；UI 显式写「费用未知（不会显示为免费）」。
- 收费/未知费用服务（`metered`/`unknown`）需单独“费用授权”勾选；缺少显式操作身份时执行器返回 `OPERATION_IDENTITY_REQUIRED` 并以 `waiting_budget` 保留批次，不触达 transport。
- 用户 API 费用与平台计费独立；本轮不实现任何平台代付/平台计费。

## 数据流向
- 本地/回环连接：文本仅到 127.0.0.1 服务，不进入账户同步；界面声明「仅本机回环/浏览器本地处理，不发送到任何真实外部服务」。
- 远端连接（byok/client_direct/self_hosted 非回环/official_hosted）：界面显示离开设备风险，必须勾选数据流同意；完全本地模式跨标签页开启时执行前检查返回 `LOCAL_ONLY_BLOCKED`（`waiting_authorization`）。
- 发送内容、付费、发布为三个独立 opt-in；发布不在本轮范围。
- 私人正文、译文、术语表、上下文、转写与媒体仅存本机按 owner 隔离 IndexedDB；localStorage/账户 API 不出现私人正文/译文（浏览器验收检查 PASS）。
- 凭据只存在既有本机服务中心；本轮未读取真实用户凭据、未调用真实外部翻译 API。

## 失败与恢复
- 429 Retry-After → `waiting_external`（waitReason=HTTP_429）；离线/网络/超时/5xx 同理；恢复/切换服务后仅重发 pending 批次。
- 重复已完成批次不重发（原子 duplicate 返回）；浏览器验收使用持久化 profile 真正关闭/重启 Chromium 后继续，已完成批次未重复请求。
