# TR-R01–TR-R07 基准缺陷复现记录

基准 `e275d6010472845610318d8b1de7cd15fc8dae47`。独立评审提供并确认了下列缺陷；修复前代码路径与复现条件记录如下（脱敏，全部合成/回环场景）：

| 编号 | 基准缺陷 | 复现输入/条件（修复前） | 修复后回归 |
| --- | --- | --- | --- |
| TR-R01 | `cloud.ts` 删除账户路径未调用已有 `eraseTranslationData` | 账户 A 含翻译文档/术语/缓存/候选；真实 UI 删除后 `GlottoFlux.translation.<A>` 仍留存 | `translation-reliability-accept.mjs`：删除后 A DB 不存在，guest/B 保留，迟到响应不重建 |
| TR-R02 | 新标签 `repairTranslationTasks(owner)` 无有效 owner 判断，将运行中批次重置 pending | t=10 owner A 认领；t=11 新标签恢复；t=12 owner B 成功再次认领同一批次，导致重复 transport | `translation-reliability.test.ts`（有效租约不可重置/第二 owner `TASK_LEASED_BY_OTHER`/fence/收费 sent 不重发）与 `translation-reliability-accept.mjs`（观察标签不重置、transport 增量 1） |
| TR-R03 | 切换服务仅替换 service，未重规划批次/协议/prompt/reuseKey | 原 structured 3 句批切到 plain 服务仍保留 3 句批次；旧 promptVersion 使合法 plain 响应报 `INVALID_STRUCTURE` | `translation-reliability.test.ts` TR-R03（plain 每批 1 段、prompt/params/reuseKey 更新、完成保留、候选独立、保护跳过） |
| TR-R04 | 仅布尔 consent/paidAuthorized、`accountActive:true` 硬编码；无任务范围绑定授权 | 服务地址/模型/范围/上下文/费用改变后旧授权可被静默继承；登出/凭据撤销后缺少最终发送前校验 | `translation-reliability.test.ts` TR-R04（15 类拒绝码）与 runner 发送前/transport 实时校验 |
| TR-R05 | 批次提交 `readDocParts` 读整本文档，任务持有全部批次内容，列表/恢复 `getAll` | 大文档每批提交读整本 segment/undo/batch items；恢复/列表加载全任务 | `translation-perf-r5.json`（100/1000/10000 浏览器、100000 纯逻辑、每批 IDB 操作、冷/热重开）与 `STORAGE_GOVERNANCE_PERFORMANCE.md` |
| TR-R06 | 执行器每次新建 `BudgetLedger`，累计消费重置；无结构化操作身份 | 同账户多任务/重启后累计预算归零；付费/未知费用缺稳定 issuer/scope/sequence，无法一致恢复/核对 | `translation-reliability.test.ts` TR-R06 + BudgetLedger hook 测试；浏览器翻译验收恢复/重试无 `OPERATION_ALREADY_CONFIRMED`/`RESERVATION_RELEASED` |
| TR-R07 | 报告 482.42 与 Vite 493.99 单位口径不一致（KiB vs decimal kB） | 同一产物按不同除数字段报告 | `ui-build-perf-r5.json` 同时给出 bytes/KiB/kB decimal/gzip 并记录修订依据 |

说明：本轮在修复后运行了上述回归；修复前独立评审复现记录为外部提供，未在已修改工作树上伪造基准运行输出。所有修复后测试/浏览器验收均 PASS（见各报告）。
