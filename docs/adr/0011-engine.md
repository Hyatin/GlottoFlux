# ADR-011 · I-B 可逆工程默认
沿用 ADR-010。I-A SchedulerInput 缺少 gap 增量、取消、恢复和章节连续开关，Checkpoint v1 严格拒绝扩展字段。保留原接口，新增独立 v1 Session 包裹原 checkpoint 和事务侧表（水位、版本、证据、运行选项），显式传入验证过的只读章节数据。内存宿主提交整个 transition，不能单独恢复裸 checkpoint。每 job 截至下一可信边界，连续分片不插 gap。Policy v1 固定树形可用索引直接寻址，gap 由边类型计算，父层执行仍为 P1。回退建立独立 journey。无远程同步。
